import Java from "frida-java-bridge";
import { logger } from "../../shared/logger";
import { callHookedMethod, prepareJavaHooks } from "./artChecks";
import { artVersion } from "./artVersion";
import { inRunnableThread } from "./javaBridgeWorkarounds";
import type { JniEnv } from "./jni";
import { inLocalFrame, isSameObject, jniFunctions, withWeakReference } from "./jni";

// Whether a value is a reference to a Java object, found out by reading memory only: with a wrong one, every JNI function
// ends the app. The low bits of a reference say what it is. All of them lead to a slot with the 32-bit address of the object:
// - 0: the address of the slot. An argument of a native method is in the frame of its Java caller, and the class of a static
//   one in its ArtMethod
// - Local: the address of the slot too, in a table of the thread
// - Global and weak: an index into a table, with a serial number that the entry in front of the slot has too
// What a slot has to point to isn't enough: the text "http" is an address in the boot image, which is full of such data.
// https://cs.android.com/android/platform/superproject/main/+/main:art/runtime/jni/local_reference_table.h
// https://cs.android.com/android/platform/superproject/main/+/main:art/runtime/indirect_reference_table.h
const KIND_MASK = 3;
const LOCAL = 1;
const GLOBAL = 2;
const WEAK = 3;
const MAX_TABLE_ENTRIES = 51200;
// The kernel maps no memory below it (`mmap_min_addr`).
const LOWEST_ADDRESS = 32768;
const POINTER = Process.pointerSize;

type EntryLayout = { serialBits: number; size: number };
type ReferenceTable = EntryLayout & { entries: NativePointer };

// Newer versions keep one slot per entry, older ones a slot for each serial number.
const ENTRY_LAYOUTS: readonly EntryLayout[] = [
  { serialBits: 3, size: 8 },
  { serialBits: 2, size: 16 },
];
const VM_SIZE_TO_SEARCH = 1024;

// Offsets in the JNIEnvExt and the Thread of ART. The fields of a Thread are relative to the one with its JNIEnv.
const JNI_ENV_THREAD = POINTER;
const THREAD_MANAGED_STACK = -4 * POINTER;
const THREAD_STACK_BEGIN = 5 * POINTER;
const THREAD_STACK_SIZE = 6 * POINTER;
const FIRST_LOCAL_TABLE_SIZE = 512;
const STRUCT_SIZE_TO_SEARCH = 512;

// Without what this version of ART keeps in another way.
export type Layout = {
  localTables?: number;
  threadEnv?: number;
  globals?: ReferenceTable;
  weakGlobals?: ReferenceTable;
  classes: Map<string, number>;
};
let layout: Layout | undefined;

const kindOf = (reference: NativePointer): number => Number(reference.and(KIND_MASK));
const withoutKind = (reference: NativePointer): NativePointer => reference.and(ptr(KIND_MASK).not());
const offsets = (size: number): number[] => [...Array(size / POINTER).keys()].map((i) => i * POINTER);

const isWithin = (address: NativePointer, begin: NativePointer, size: number | NativePointer): boolean =>
  address.compare(begin) >= 0 && address.compare(begin.add(size)) < 0;

// A thread has one small table, or a list of tables, each as large as all before it.
function isInLocalTable(env: NativePointer, offset: number, slot: NativePointer): boolean {
  const [smallTable, begin, end] = [0, 1, 2].map((i) => env.add(offset + i * POINTER).readPointer());
  if (!smallTable.isNull()) return isWithin(slot, smallTable, FIRST_LOCAL_TABLE_SIZE);
  const count = Number(end.sub(begin)) / POINTER;
  for (let i = 0; i < count && count < 32; i++) {
    if (isWithin(slot, begin.add(i * POINTER).readPointer(), FIRST_LOCAL_TABLE_SIZE * 2 ** Math.max(i - 1, 0))) return true;
  }
  return false;
}

// Whether an address is on the stack of the thread, above the frame of the last Java method, so that no native code uses it.
function isInJavaFrame(env: NativePointer, threadEnv: number, address: NativePointer): boolean {
  const field = env.add(JNI_ENV_THREAD).readPointer().add(threadEnv);
  if (!isWithin(address, field.add(THREAD_STACK_BEGIN).readPointer(), field.add(THREAD_STACK_SIZE).readPointer())) return false;
  // Each call from native code to Java starts a new part of the stack, which has a link to the one before.
  for (let part = field.add(THREAD_MANAGED_STACK); !part.isNull(); part = part.add(POINTER).readPointer()) {
    const frame = withoutKind(part.readPointer());
    if (!frame.isNull()) return address.compare(frame) > 0;
  }
  return false;
}

function slotInTable({ entries, serialBits, size }: ReferenceTable, reference: NativePointer): NativePointer | undefined {
  const bits = Number(reference);
  const index = Math.floor(bits / 2 ** (2 + serialBits));
  if (index >= MAX_TABLE_ENTRIES) return undefined;
  const serial = (bits >>> 2) & (2 ** serialBits - 1);
  const entry = entries.add(index * size);
  return entry.readU32() === serial ? entry.add(size === 8 ? 4 : 4 + 4 * serial) : undefined;
}

// The garbage collector fills memory that it moves objects to when it is first used, and until then, Frida can't read it.
function readAddress(address: NativePointer): number | "moving" {
  // E.g. a small number. Finding the range of an address takes milliseconds.
  if (address.compare(LOWEST_ADDRESS) < 0) throw new Error("no address");
  try {
    return address.readU32();
  } catch (e) {
    if (Process.findRangeByAddress(address)?.protection.startsWith("r")) return "moving";
    throw e;
  }
}

// java.lang.Class is the only class that is its own class.
function classOfClassesIn(slot: NativePointer | undefined): number | undefined {
  try {
    const address = slot?.readU32();
    return address && ptr(address).readU32() === address ? address : undefined;
  } catch {
    return undefined;
  }
}

// The offset of the tables in the JavaVM differs between versions of ART, so look for the entries of known references.
function findTable(references: NativePointer[]): ReferenceTable | undefined {
  const { handle: vm } = Java.vm as unknown as { handle: NativePointer };
  for (const offset of offsets(VM_SIZE_TO_SEARCH)) {
    for (const entryLayout of ENTRY_LAYOUTS) {
      try {
        const table = { ...entryLayout, entries: vm.add(offset).readPointer() };
        if (references.every((reference) => classOfClassesIn(slotInTable(table, reference)) !== undefined)) return table;
      } catch {}
    }
  }
  return undefined;
}

function findLocalTables(env: NativePointer, slot: NativePointer): number | undefined {
  return offsets(STRUCT_SIZE_TO_SEARCH).find((offset) => {
    try {
      return isInLocalTable(env, offset, slot);
    } catch {
      return false;
    }
  });
}

function findThreadEnv(env: NativePointer): number | undefined {
  const thread = env.add(JNI_ENV_THREAD).readPointer();
  const offset = offsets(STRUCT_SIZE_TO_SEARCH).find((offset) => thread.add(offset).readPointer().equals(env));
  if (offset === undefined) return undefined;
  const [begin, size] = [THREAD_STACK_BEGIN, THREAD_STACK_SIZE].map((field) => Number(thread.add(offset + field).readPointer()));
  const isStack = begin > 0 && begin % 4096 === 0 && size > 0 && size < 2 ** 32;
  return isStack ? offset : undefined;
}

export function findLayout(): Layout {
  return inLocalFrame(() => {
    const env: JniEnv = Java.vm.getEnv();
    const classClass = env.findClass("java/lang/Class");
    const globals = [env.newGlobalRef(classClass), env.newGlobalRef(classClass)];
    try {
      return {
        localTables: findLocalTables(env.handle, withoutKind(classClass)),
        threadEnv: findThreadEnv(env.handle),
        globals: findTable(globals),
        weakGlobals: withWeakReference(classClass, (first) => withWeakReference(classClass, (second) => findTable([first, second]))),
        classes: new Map(),
      };
    } finally {
      globals.forEach((reference) => env.deleteGlobalRef(reference));
    }
  });
}

// Enough that ART needs further tables for them.
const MANY_LOCAL_REFERENCES = 600;

const isTrue = (check: () => boolean): boolean => {
  try {
    return check();
  } catch {
    return false;
  }
};

// The layout without the parts that don't fit other references than those that it was found with, e.g. as a table has another size. A
// wrong part would reject references, and frooky wouldn't show their objects.
export function withoutWrongParts(layout: Layout, mayHook = true): Layout {
  const { handle: env } = Java.vm.getEnv() as JniEnv;
  const isLocalFine = ({ localTables }: Layout) =>
    localTables !== undefined &&
    !isInLocalTable(env, localTables, Memory.alloc(POINTER)) &&
    inLocalFrame(() => {
      const classClass = (Java.vm.getEnv() as JniEnv).findClass("java/lang/Class");
      for (let i = 0; i < MANY_LOCAL_REFERENCES; i++) {
        const reference = (Java.vm.getEnv() as JniEnv).newLocalRef(classClass);
        if (i % 50 === 0 && !isInLocalTable(env, localTables, withoutKind(reference))) return false;
      }
      return true;
    });
  // Each round uses the same entry again, with another serial number.
  const isTableFine = (
    table: ReferenceTable | undefined,
    create: (object: NativePointer) => NativePointer,
    remove: (reference: NativePointer) => void,
  ) =>
    table !== undefined &&
    inLocalFrame(() => {
      const classClass = (Java.vm.getEnv() as JniEnv).findClass("java/lang/Class");
      for (let round = 0; round < 10; round++) {
        const reference = create(classClass);
        const isFound = classOfClassesIn(slotInTable(table, reference)) !== undefined;
        remove(reference);
        if (!isFound || classOfClassesIn(slotInTable(table, reference)) !== undefined) return false;
      }
      return true;
    });
  const jni = Java.vm.getEnv() as JniEnv;
  const { newWeakGlobalRef, deleteWeakGlobalRef } = jniFunctions(jni);
  return {
    ...layout,
    localTables: isTrue(() => isLocalFine(layout)) ? layout.localTables : undefined,
    threadEnv: !mayHook || isTrue(() => findsArguments(layout)) ? layout.threadEnv : undefined,
    globals: isTrue(() =>
      isTableFine(
        layout.globals,
        (object) => jni.newGlobalRef(object),
        (reference) => jni.deleteGlobalRef(reference),
      ),
    )
      ? layout.globals
      : undefined,
    weakGlobals: isTrue(() =>
      isTableFine(
        layout.weakGlobals,
        (object) => newWeakGlobalRef(env, object),
        (reference) => deleteWeakGlobalRef(env, reference),
      ),
    )
      ? layout.weakGlobals
      : undefined,
  };
}

// Whether the arguments that Java passes to a native method, here the replacement of a hook, are found in the frame of their caller.
function findsArguments(layout: Layout): boolean {
  if (layout.threadEnv === undefined) return false;
  let isFound = true;
  let count = 0;
  const isCalled = callHookedMethod((instance, argument) => {
    for (const { $h: reference } of [instance, argument]) {
      if (kindOf(reference) !== 0) continue;
      count++;
      const slot = slotOf(layout, reference);
      isFound &&= slot !== undefined && slot !== "unknown" && slot.isOfClass === false;
    }
  });
  // If it can't be tried, the layout stays as it is.
  return isCalled === undefined || count === 0 || isFound;
}

function setLayout(mayHook: boolean): Layout {
  const found = withoutWrongParts(findLayout(), mayHook);
  // Another thread can have set it meanwhile.
  if (layout) return layout;
  layout = found;
  if (!found.localTables || !found.threadEnv || !found.globals || !found.weakGlobals) {
    logger.warn(
      `This build of ART (version ${artVersion() ?? "unknown"}) keeps references to Java objects in another way, so frooky can't check all of them: a native hook whose jobject, jstring or jbyteArray is something else can end the app`,
    );
  }
  return layout;
}

// Checks how ART keeps references. It hooks a Java method for that, so call it before native hooks are installed.
export function prepareReferences(): void {
  if (layout) return;
  try {
    Java.vm.perform(() => {
      prepareJavaHooks();
      setLayout(true);
    });
  } catch (e) {
    logger.debug(`Couldn't check the references to Java objects before the first hook: ${e}`);
  }
}

// ART never moves a class, so its address identifies it.
function addressOfClass({ globals, classes }: Layout, jniName: string): number | undefined {
  if (!globals) return undefined;
  let address = classes.get(jniName);
  if (address === undefined) {
    address = inLocalFrame(() => {
      const env: JniEnv = Java.vm.getEnv();
      const reference = env.newGlobalRef(env.findClass(jniName));
      try {
        return slotInTable(globals, reference)!.readU32();
      } finally {
        env.deleteGlobalRef(reference);
      }
    });
    classes.set(jniName, address);
  }
  return address;
}

type Slot = { address: NativePointer; isOfClass?: boolean };

function slotOf({ localTables, threadEnv, globals, weakGlobals }: Layout, reference: NativePointer): Slot | "unknown" | undefined {
  const { handle: env }: JniEnv = Java.vm.getEnv();
  const kind = kindOf(reference);
  if (kind === 0) {
    if (threadEnv === undefined) return "unknown";
    return { address: reference, isOfClass: !isInJavaFrame(env, threadEnv, reference) };
  }
  if (kind === LOCAL) {
    if (localTables === undefined) return "unknown";
    const address = withoutKind(reference);
    return isInLocalTable(env, localTables, address) ? { address } : undefined;
  }
  const table = kind === GLOBAL ? globals : weakGlobals;
  if (!table) return "unknown";
  const address = slotInTable(table, reference);
  return address && { address };
}

function holdsObject({ address, isOfClass }: Slot, classOfClasses: number, wantedClass?: number): boolean {
  const object = readAddress(address);
  if (object === "moving") return true;
  if (object === 0 || object % 8 !== 0) return false;
  const objectClass = readAddress(ptr(object));
  if (objectClass === "moving") return true;
  if (isOfClass) return objectClass === classOfClasses && (wantedClass ?? classOfClasses) === classOfClasses;
  if (wantedClass !== undefined) return objectClass === wantedClass;
  return objectClass !== 0 && readAddress(ptr(objectClass)) === classOfClasses;
}

// `jniName`: the class that the object must have, e.g. `java/lang/String`, for a final class. No exception may be pending. A
// reference of a kind that this version of ART keeps in an unknown way counts as one.
export function isJavaReference(value: NativePointer, jniName?: string): boolean {
  layout ??= setLayout(false);
  const classOfClasses = addressOfClass(layout, "java/lang/Class");
  if (classOfClasses === undefined) return true;
  const wantedClass = jniName === undefined ? undefined : addressOfClass(layout, jniName);
  try {
    const slot = slotOf(layout, value);
    if (slot === undefined) return false;
    // Holds ART's shared mutator lock while reading the heap so MarkCompact cannot unmap `dalvik-main space` underneath.
    const holds =
      slot === "unknown" ||
      inRunnableThread(() => {
        try {
          return holdsObject(slot, classOfClasses, wantedClass);
        } catch {
          return false;
        }
      });
    // The object of a weak reference can be gone, and then it is the same as NULL.
    return holds && (kindOf(value) !== WEAK || !isSameObject(value, NULL));
  } catch {}
  return false;
}
