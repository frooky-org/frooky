import ObjC from "frida-objc-bridge";
import { compileCModule } from "../../shared/gum/cModule";
import { classListState } from "./objcBridgeWorkarounds";

// Indexes the classes in native code: for ~100,000 classes about 15 times as fast as the JS index, which is built
// where C code can't be compiled. The index is rebuilt whenever the number of classes changes or a library is loaded.
const SUBCLASS_INDEX_SOURCE = /* c */ `
#include <stdint.h>

extern int objc_getClassList (void **buffer, int buffer_count);
extern void *class_getSuperclass (void *cls);

static uint32_t
hash_ptr (const void *p, uint32_t mask)
{
  uintptr_t v = ((uintptr_t) p) >> 3;
  v ^= v >> 33;
  v *= 0xff51afd7ed558ccdULL;
  v ^= v >> 33;
  return ((uint32_t) v) & mask;
}

int
build_subclass_index (void **classes, void **supers, int32_t *next, int32_t *buckets, int count, uint32_t bucket_mask)
{
  for (uint32_t b = 0; b <= bucket_mask; b++)
    buckets[b] = -1;

  int filled = objc_getClassList (classes, count);
  if (filled > count)
    filled = count;

  for (int i = 0; i < filled; i++)
  {
    void *sup = class_getSuperclass (classes[i]);
    supers[i] = sup;
    if (sup == 0)
    {
      next[i] = -1;
      continue;
    }
    uint32_t slot = hash_ptr (sup, bucket_mask);
    next[i] = buckets[slot];
    buckets[slot] = i;
  }
  return filled;
}

int
collect_subclasses (
    void *base,
    void **classes,
    void **supers,
    const int32_t *next,
    const int32_t *buckets,
    uint32_t bucket_mask,
    void **out,
    int capacity)
{
  if (capacity <= 0)
    return 0;
  int out_count = 0;
  int cursor = 0;

  uint32_t slot = hash_ptr (base, bucket_mask);
  for (int i = buckets[slot]; i != -1; i = next[i])
  {
    if (supers[i] == base && out_count < capacity)
      out[out_count++] = classes[i];
  }

  while (cursor < out_count)
  {
    void *cur = out[cursor++];
    uint32_t cur_slot = hash_ptr (cur, bucket_mask);
    for (int i = buckets[cur_slot]; i != -1; i = next[i])
    {
      if (supers[i] == cur && out_count < capacity)
        out[out_count++] = classes[i];
    }
  }
  return out_count;
}
`;

type NativeSubclassIndex = {
  cm: CModule;
  build: NativeFunction<number, [NativePointer, NativePointer, NativePointer, NativePointer, number, number]>;
  collect: NativeFunction<number, [NativePointer, NativePointer, NativePointer, NativePointer, NativePointer, number, NativePointer, number]>;
};

// All subclasses of a class, each after its superclass.
export type SubclassIndex = (base: NativePointer) => NativePointer[];

let nativeIndex: NativeSubclassIndex | null | undefined;
let subclassIndex: SubclassIndex | undefined;
let indexedState: string | undefined;

function getNativeIndex(): NativeSubclassIndex | null {
  if (nativeIndex !== undefined) return nativeIndex;
  try {
    const cm = compileCModule(SUBCLASS_INDEX_SOURCE, {
      objc_getClassList: Module.getGlobalExportByName("objc_getClassList"),
      class_getSuperclass: Module.getGlobalExportByName("class_getSuperclass"),
    });
    nativeIndex = {
      cm,
      build: new NativeFunction(cm.build_subclass_index, "int", ["pointer", "pointer", "pointer", "pointer", "int", "uint32"]),
      collect: new NativeFunction(cm.collect_subclasses, "int", ["pointer", "pointer", "pointer", "pointer", "pointer", "uint32", "pointer", "int"]),
    };
  } catch {
    nativeIndex = null;
  }
  return nativeIndex;
}

function nextPowerOfTwo(n: number): number {
  let p = 16;
  while (p < n) p *= 2;
  return p;
}

export function buildSubclassIndex(classCount: number, inJs = false): SubclassIndex {
  const native = inJs ? null : getNativeIndex();
  return native ? indexInNativeCode(native, classCount) : indexInJs(classCount);
}

function indexInNativeCode(native: NativeSubclassIndex, classCount: number): SubclassIndex {
  const bucketCount = nextPowerOfTwo(Math.max(classCount * 2, 16));
  const bucketMask = bucketCount - 1;
  const ptrBytes = Math.max(classCount, 1) * Process.pointerSize;
  const classes = Memory.alloc(ptrBytes);
  const supers = Memory.alloc(ptrBytes);
  const next = Memory.alloc(Math.max(classCount, 1) * 4);
  const buckets = Memory.alloc(bucketCount * 4);
  const out = Memory.alloc(ptrBytes);
  const filled = native.build(classes, supers, next, buckets, classCount, bucketMask);
  return (base) => {
    const matched = native.collect(base, classes, supers, next, buckets, bucketMask, out, filled);
    const subclasses: NativePointer[] = [];
    for (let i = 0; i < matched; i++) subclasses.push(out.add(i * Process.pointerSize).readPointer());
    return subclasses;
  };
}

function indexInJs(classCount: number): SubclassIndex {
  const buffer = Memory.alloc(Math.max(classCount, 1) * Process.pointerSize);
  // Clamp in case classes were registered concurrently, since the buffer only holds `classCount` entries.
  return indexOfList(buffer, Math.min(classCount, ObjC.api.objc_getClassList(buffer, classCount) as number));
}

function indexOfList(classes: NativePointer, count: number): SubclassIndex {
  const api = ObjC.api;
  const directSubclasses = new Map<string, NativePointer[]>();
  for (let i = 0; i < count; i++) {
    const objcClass = classes.add(i * Process.pointerSize).readPointer();
    const superClass: NativePointer = api.class_getSuperclass(objcClass);
    if (superClass.isNull()) continue;
    const superKey = superClass.toString();
    let list = directSubclasses.get(superKey);
    if (!list) {
      list = [];
      directSubclasses.set(superKey, list);
    }
    list.push(objcClass);
  }
  return (base) => {
    const subclasses = [...(directSubclasses.get(base.toString()) ?? [])];
    for (let i = 0; i < subclasses.length; i++) {
      const next = directSubclasses.get(subclasses[i].toString());
      if (next) {
        for (let j = 0; j < next.length; j++) subclasses.push(next[j]);
      }
    }
    return subclasses;
  };
}

export function loadedSubclassIndex(): SubclassIndex {
  const state = classListState();
  if (!subclassIndex || state !== indexedState) {
    subclassIndex = buildSubclassIndex(ObjC.api.objc_getClassList(NULL, 0));
    indexedState = state;
  }
  return subclassIndex;
}

type ClassSearch = {
  imageCount: NativeFunction<number, []>;
  imageHeader: NativeFunction<NativePointer, [number]>;
  // Finds the subclasses that one library brings, also those that nothing has used yet.
  enumerate: NativeFunction<void, [NativePointer, NativePointer, NativePointer, NativePointer, NativePointer]>;
  // Those that were used before, also the ones that the app or the Swift runtime has created.
  copyUsed: NativeFunction<NativePointer, [NativePointer]>;
  block: ObjC.Block;
  found: NativePointer[];
};
let classSearch: ClassSearch | null | undefined;

// Undefined before iOS 16.
function getClassSearch(): ClassSearch | undefined {
  if (classSearch !== undefined) return classSearch ?? undefined;
  const [enumerate, copyUsed] = ["objc_enumerateClasses", "objc_copyRealizedClassList"].map((name) => Module.findGlobalExportByName(name));
  if (!enumerate || !copyUsed) {
    classSearch = null;
    return undefined;
  }
  const search: ClassSearch = {
    imageCount: new NativeFunction(Module.getGlobalExportByName("_dyld_image_count"), "uint32", []),
    imageHeader: new NativeFunction(Module.getGlobalExportByName("_dyld_get_image_header"), "pointer", ["uint32"]),
    enumerate: new NativeFunction(enumerate, "void", ["pointer", "pointer", "pointer", "pointer", "pointer"]),
    copyUsed: new NativeFunction(copyUsed, "pointer", ["pointer"]),
    block: new ObjC.Block({
      retType: "void",
      argTypes: ["pointer", "pointer"],
      implementation: (objcClass: NativePointer) => void search.found.push(objcClass),
    }),
    found: [],
  };
  return (classSearch = search);
}

// Whether the search is faster than an index of all classes, which iOS has to prepare first, and which C code can't build there.
export const isSearchFaster = (): boolean => subclassIndex === undefined && getNativeIndex() === null && getClassSearch() !== undefined;

// An app uses ~6,000 classes. Once something has asked for the list of all classes, iOS counts all of them as used.
const MAX_USED_CLASSES = 20_000;

// Undefined if an index of all classes is faster.
export function usedSubclassIndex(maxClasses = MAX_USED_CLASSES): SubclassIndex | undefined {
  const count = Memory.alloc(4);
  const classes = getClassSearch()!.copyUsed(count);
  try {
    return count.readU32() > maxClasses ? undefined : indexOfList(classes, count.readU32());
  } finally {
    ObjC.api.free(classes);
  }
}

// As in an index of all classes, except the generic classes of Swift that nothing has used yet.
export function searchSubclasses(base: NativePointer, used: SubclassIndex): NativePointer[] {
  const { imageCount, imageHeader, enumerate, block, found } = getClassSearch()!;
  found.length = 0;
  for (let i = 0; i < imageCount(); i++) {
    const header = imageHeader(i);
    if (!header.isNull()) enumerate(header, NULL, NULL, base, block.handle);
  }
  const { class_getInstanceMethod, class_getSuperclass } = ObjC.api;
  // Every root class has this method. Looking it up prepares a class that nothing has used yet, whose methods can't be read before.
  for (const objcClass of found) class_getInstanceMethod(objcClass, ObjC.selector("dealloc"));

  const subclasses = new Map([...used(base), ...found].map((objcClass) => [objcClass.toString(), objcClass]));
  const depthOf = (objcClass: NativePointer): number =>
    objcClass.equals(base) || objcClass.isNull() ? 0 : 1 + depthOf(class_getSuperclass(objcClass));
  return [...subclasses.values()]
    .map((objcClass) => ({ objcClass, depth: depthOf(objcClass) }))
    .sort((a, b) => a.depth - b.depth)
    .map(({ objcClass }) => objcClass);
}
