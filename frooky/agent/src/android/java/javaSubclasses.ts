import Java from "frida-java-bridge";
import { getApi, getArtMethodSpec, withRunnableArtThread } from "frida-java-bridge/lib/android.js";
import { compileCModule } from "../../shared/gum/cModule";
import { useJavaClass } from "./decoders/helpers/javaValues";
import { descriptorToClassName, methodAccessFlags, resolveArtMethod, withClassDescriptorReader, withClassHandle } from "./javaBridgeWorkarounds";
import { classFactoryOf } from "./javaClassFactories";
import { deleteGlobalRef, JavaMethod, newGlobalRef, readLongArrayPointers } from "./jni";

const ACC_PRIVATE = 0x0002;
const ACC_FINAL = 0x0010;
const ACC_BRIDGE = 0x0040;
const ACC_INTERFACE = 0x0200;
const ACC_ABSTRACT = 0x0400;

const DEX_MAGIC = 0x0a786564;
const CDEX_MAGIC = 0x78656463;
const DEX_ENDIAN_CONSTANT = 0x12345678;

const getClassModifiers = new JavaMethod<number>("java.lang.Class", "getModifiers", "()I", "int32");

export type SubtypeCandidate = {
  className: string;
  descriptor: string;
  loader: Java.Wrapper | null;
};

export const classNameToDescriptor = (name: string): string => (name.startsWith("[") ? name.replace(/\./g, "/") : `L${name.replace(/\./g, "/")};`);
export const classModifiers = (javaClass: Java.Wrapper): number => withClassHandle(javaClass, (handle) => getClassModifiers.call(handle));
export const isInterface = (javaClass: Java.Wrapper): boolean => (classModifiers(javaClass) & ACC_INTERFACE) !== 0;
export const isFinalClass = (javaClass: Java.Wrapper): boolean => (classModifiers(javaClass) & ACC_FINAL) !== 0;
export const isBridgeMethod = (method: Java.Method): boolean => (methodAccessFlags(method) & ACC_BRIDGE) !== 0;
export const isPrivateMethod = (method: Java.Method): boolean => (methodAccessFlags(method) & ACC_PRIVATE) !== 0;
export const isAbstractMethod = (method: Java.Method): boolean => (methodAccessFlags(method) & ACC_ABSTRACT) !== 0;
export const isOverridableMethod = (method: Java.Method): boolean =>
  method.type === Java.MethodType.Instance && (methodAccessFlags(method) & (ACC_PRIVATE | ACC_FINAL)) === 0;

// Scans ART's loaded mirror::Class table, declared ArtMethod arrays, and in-memory DEX class_def_item tables without loading classes or running <clinit>.
const SUBCLASS_SCAN_SOURCE = `
#include <stdint.h>
#include <string.h>

typedef struct {
  const void *vtable;
  const uint32_t *supers;
  const uint32_t *ifaces;
  uint32_t *out;
  uint32_t super_count, iface_count, capacity, total;
  uint32_t super_off, if_table_off, component_off;
} SubtypeVisitor;

typedef struct {
  const void *vtable;
  const uint32_t *entry_supers;
  const uint32_t *hook_starts;
  const uint16_t *hook_vtable_idxs;
  uint32_t *out_pairs;
  uint32_t entry_count, capacity, total;
  uint32_t super_off, component_off, methods_off, virt_off, data_off, am_size, am_flags_off, am_idx_off;
} OverrideVisitor;

static uint16_t read_u16 (const uint8_t *p) { return (uint16_t) p[0] | ((uint16_t) p[1] << 8); }
static uint32_t read_u32 (const uint8_t *p) { return (uint32_t) p[0] | ((uint32_t) p[1] << 8) | ((uint32_t) p[2] << 16) | ((uint32_t) p[3] << 24); }

const uint8_t *
dex_string_bytes (const uint8_t *header, const uint8_t *table_base, const uint8_t *data_base, uint32_t str_idx)
{
  const uint8_t *p = data_base + read_u32 (table_base + read_u32 (header + 0x3c) + str_idx * 4);
  while (*p++ & 0x80)
    ;
  return p;
}

static uint8_t
visit_loaded_class (SubtypeVisitor *s, uintptr_t klass)
{
  if (klass == 0 || klass > 0xffffffffULL || *(const uint32_t *) (klass + s->component_off) != 0)
    return 1;
  uint32_t k32 = (uint32_t) klass;
  uint8_t matched = 0;

  for (uint32_t i = 0; i < s->super_count && !matched; i++)
  {
    if (k32 == s->supers[i])
      continue;
    for (uint32_t cur = *(const uint32_t *) (klass + s->super_off); cur != 0; cur = *(const uint32_t *) ((uintptr_t) cur + s->super_off))
      if (cur == s->supers[i]) { matched = 1; break; }
  }

  if (!matched && s->iface_count > 0)
  {
    uintptr_t if_table = (uintptr_t) *(const uint32_t *) (klass + s->if_table_off);
    if (if_table != 0)
    {
      int32_t len = *(const int32_t *) (if_table + 8);
      for (int32_t i = 0; i < len && !matched; i += 2)
      {
        uint32_t iface = *(const uint32_t *) (if_table + 12 + (uint32_t) i * 4);
        if (iface == k32)
          continue;
        for (uint32_t j = 0; j < s->iface_count; j++)
          if (iface == s->ifaces[j]) { matched = 1; break; }
      }
    }
  }

  if (matched)
  {
    if (s->total < s->capacity)
      s->out[s->total] = k32;
    s->total++;
  }
  return 1;
}

uint32_t
collect_loaded_subtypes (
    void (*visit_fn) (const void *, SubtypeVisitor *),
    const void *linker,
    const uint32_t *supers, uint32_t super_count,
    const uint32_t *ifaces, uint32_t iface_count,
    const uint32_t *offs,
    uint32_t *out, uint32_t capacity)
{
  const void *vt[4] = { 0, 0, (const void *) visit_loaded_class, 0 };
  SubtypeVisitor s = { vt, supers, ifaces, out, super_count, iface_count, capacity, 0, offs[0], offs[1], offs[2] };
  visit_fn (linker, &s);
  return s.total;
}

static uint8_t
visit_overriding_class (OverrideVisitor *s, uintptr_t klass)
{
  if (klass == 0 || klass > 0xffffffffULL || *(const uint32_t *) (klass + s->component_off) != 0)
    return 1;
  uint64_t methods_u64 = *(const uint64_t *) (klass + s->methods_off);
  if (methods_u64 == 0)
    return 1;
  uint32_t k32 = (uint32_t) klass;

  for (uint32_t cur = *(const uint32_t *) (klass + s->super_off); cur != 0; cur = *(const uint32_t *) ((uintptr_t) cur + s->super_off))
  {
    for (uint32_t e = 0; e < s->entry_count; e++)
    {
      if (cur != s->entry_supers[e] || k32 == cur)
        continue;
      const uint8_t *m_base = (const uint8_t *) (uintptr_t) methods_u64;
      uint32_t m_count = *(const uint32_t *) m_base;
      uint16_t v_start = *(const uint16_t *) (klass + s->virt_off);
      uint32_t h_start = s->hook_starts[e], h_end = s->hook_starts[e + 1];
      for (uint32_t m = v_start; m < m_count; m++)
      {
        const uint8_t *am = m_base + s->data_off + m * s->am_size;
        if (*(const uint32_t *) (am + s->am_flags_off) & 0x0001044aU)
          continue;
        uint16_t v_idx = *(const uint16_t *) (am + s->am_idx_off);
        for (uint32_t h = h_start; h < h_end; h++)
        {
          if (v_idx == s->hook_vtable_idxs[h])
          {
            if (s->total < s->capacity) { s->out_pairs[s->total * 2] = k32; s->out_pairs[s->total * 2 + 1] = h; }
            s->total++;
          }
        }
      }
    }
  }
  return 1;
}

uint32_t
collect_overriding_subtypes (
    void (*visit_fn) (const void *, OverrideVisitor *),
    const void *linker,
    const uint32_t *entry_supers,
    const uint32_t *hook_starts,
    uint32_t entry_count,
    const uint16_t *hook_vtable_idxs,
    const uint32_t *layout,
    uint32_t *out_pairs,
    uint32_t capacity)
{
  const void *vt[4] = { 0, 0, (const void *) visit_overriding_class, 0 };
  OverrideVisitor s = {
    vt, entry_supers, hook_starts, hook_vtable_idxs, out_pairs, entry_count, capacity, 0,
    layout[0], layout[1], layout[2], layout[3], layout[4], layout[5], layout[6], layout[7]
  };
  visit_fn (linker, &s);
  return s.total;
}

static int32_t
find_dex_type_idx (const uint8_t *header, const uint8_t *table_base, const uint8_t *data_base, const char *desc)
{
  uint32_t lo = 0, hi = read_u32 (header + 0x38), found_str = 0xffffffffU;
  while (lo < hi)
  {
    uint32_t mid = lo + ((hi - lo) >> 1);
    int cmp = strcmp ((const char *) dex_string_bytes (header, table_base, data_base, mid), desc);
    if (cmp == 0) { found_str = mid; break; }
    if (cmp < 0) lo = mid + 1; else hi = mid;
  }
  if (found_str == 0xffffffffU)
    return -1;

  uint32_t type_off = read_u32 (header + 0x44);
  lo = 0;
  hi = read_u32 (header + 0x40);
  while (lo < hi)
  {
    uint32_t mid = lo + ((hi - lo) >> 1);
    uint32_t desc_idx = read_u32 (table_base + type_off + mid * 4);
    if (desc_idx == found_str) return (int32_t) mid;
    if (desc_idx < found_str) lo = mid + 1; else hi = mid;
  }
  return -1;
}

uint32_t
scan_dex_subtypes (
    const uint8_t *header, const uint8_t *table_base, const uint8_t *data_base,
    const char * const *seeds, uint32_t seed_count,
    uint8_t *is_subtype, uint8_t *matched_def, uint32_t *out_defs)
{
  uint32_t type_count = read_u32 (header + 0x40), def_count = read_u32 (header + 0x60), def_off = read_u32 (header + 0x64);
  if (type_count == 0 || def_count == 0)
    return 0;

  uint8_t any_seed = 0;
  for (uint32_t i = 0; i < seed_count; i++)
  {
    int32_t idx = find_dex_type_idx (header, table_base, data_base, seeds[i]);
    if (idx >= 0 && (uint32_t) idx < type_count && !is_subtype[idx]) { is_subtype[idx] = 1; any_seed = 1; }
  }
  if (!any_seed)
    return 0;

  uint32_t out_count = 0;
  for (uint8_t changed = 1; changed; )
  {
    changed = 0;
    for (uint32_t i = 0; i < def_count; i++)
    {
      if (matched_def[i])
        continue;
      const uint8_t *def = table_base + def_off + i * 32;
      uint32_t super_idx = read_u32 (def + 8);
      uint8_t hit = (super_idx < type_count && is_subtype[super_idx]);
      if (!hit)
      {
        uint32_t ifaces_off = read_u32 (def + 12);
        if (ifaces_off != 0)
        {
          const uint8_t *ifaces = data_base + ifaces_off;
          uint32_t cnt = read_u32 (ifaces);
          for (uint32_t k = 0; k < cnt; k++)
          {
            uint16_t iface_idx = read_u16 (ifaces + 4 + k * 2);
            if (iface_idx < type_count && is_subtype[iface_idx]) { hit = 1; break; }
          }
        }
      }
      if (hit)
      {
        matched_def[i] = 1;
        out_defs[out_count++] = i;
        uint32_t cls_idx = read_u32 (def);
        if (cls_idx < type_count && !is_subtype[cls_idx]) { is_subtype[cls_idx] = 1; changed = 1; }
      }
    }
  }
  return out_count;
}
`;

type NativeScanner = {
  cm: CModule;
  dexStringBytes: NativeFunction<NativePointer, [NativePointer, NativePointer, NativePointer, number]>;
  collectLoaded: NativeFunction<
    number,
    [NativePointer, NativePointer, NativePointer, number, NativePointer, number, NativePointer, NativePointer, number]
  >;
  collectOverriding: NativeFunction<
    number,
    [NativePointer, NativePointer, NativePointer, NativePointer, number, NativePointer, NativePointer, NativePointer, number]
  >;
  scanDex: NativeFunction<number, [NativePointer, NativePointer, NativePointer, NativePointer, number, NativePointer, NativePointer, NativePointer]>;
};

let cachedScanner: NativeScanner | undefined;

function getNativeScanner(): NativeScanner {
  if (cachedScanner) return cachedScanner;
  const cm = compileCModule(SUBCLASS_SCAN_SOURCE);
  cachedScanner = {
    cm,
    dexStringBytes: new NativeFunction(cm.dex_string_bytes, "pointer", ["pointer", "pointer", "pointer", "uint32"]),
    collectLoaded: new NativeFunction(
      cm.collect_loaded_subtypes,
      "uint32",
      ["pointer", "pointer", "pointer", "uint32", "pointer", "uint32", "pointer", "pointer", "uint32"],
      { exceptions: "propagate" },
    ),
    collectOverriding: new NativeFunction(
      cm.collect_overriding_subtypes,
      "uint32",
      ["pointer", "pointer", "pointer", "pointer", "uint32", "pointer", "pointer", "pointer", "uint32"],
      { exceptions: "propagate" },
    ),
    scanDex: new NativeFunction(
      cm.scan_dex_subtypes,
      "uint32",
      ["pointer", "pointer", "pointer", "pointer", "uint32", "pointer", "pointer", "pointer"],
      { exceptions: "propagate" },
    ),
  };
  return cachedScanner;
}

type ClassFieldOffsets = {
  offsBuf: NativePointer;
  superClass: number;
  componentType: number;
  accessFlags: number;
  classLoader: number;
  methods: number;
  virtualMethodsOffset: number;
};
let cachedOffsets: ClassFieldOffsets | null | undefined;

function getClassFieldOffsets(): ClassFieldOffsets | null {
  if (cachedOffsets !== undefined) return cachedOffsets;
  try {
    const Class = useJavaClass("java.lang.Class");
    const Unsafe = useJavaClass("sun.misc.Unsafe");
    const theUnsafe = Unsafe.class.getDeclaredField("theUnsafe");
    theUnsafe.setAccessible(true);
    const unsafe = Java.cast(theUnsafe.get(null), Unsafe);
    const off = (name: string) => Number(unsafe.objectFieldOffset(Class.class.getDeclaredField(name)));
    const superClass = off("superClass");
    const ifTable = off("ifTable");
    const componentType = off("componentType");
    const offsBuf = Memory.alloc(12);
    [superClass, ifTable, componentType].forEach((v, i) => offsBuf.add(i * 4).writeU32(v >>> 0));
    cachedOffsets = {
      offsBuf,
      superClass,
      componentType,
      accessFlags: off("accessFlags"),
      classLoader: off("classLoader"),
      methods: off("methods"),
      virtualMethodsOffset: off("virtualMethodsOffset"),
    };
  } catch {
    cachedOffsets = null;
  }
  return cachedOffsets;
}

type ArtSubtypeApi = {
  flavor?: string;
  vm?: NativePointer;
  artClassLinker?: { address: NativePointer };
  "art::ClassLinker::VisitClasses"?: NativePointer;
  "art::mirror::Class::GetDescriptor"?: NativePointer;
  "art::JavaVMExt::DecodeGlobal"?: (vm: NativePointer, thread: NativePointer, ref: NativePointer) => NativePointer;
  "art::JavaVMExt::AddGlobalRef"?: (vm: NativePointer, thread: NativePointer, obj: NativePointer) => NativePointer;
  $delete?: (ptr: NativePointer) => void;
};

type OverrideLayout = { layoutBuf: NativePointer; methodIdxOff: number };
let cachedOverrideLayout: OverrideLayout | null | undefined;

function getOverrideLayout(api: ArtSubtypeApi, offsets: ClassFieldOffsets): OverrideLayout | null {
  if (cachedOverrideLayout !== undefined) return cachedOverrideLayout;
  cachedOverrideLayout = null;
  try {
    const spec = getArtMethodSpec(Java.vm);
    const AbstractMap = useJavaClass("java.util.AbstractMap");
    const HashMap = useJavaClass("java.util.HashMap");
    const absGet = resolveArtMethod(AbstractMap.get.overload("java.lang.Object"));
    const hashGet = resolveArtMethod(HashMap.get.overload("java.lang.Object"));
    const absSize = resolveArtMethod(AbstractMap.size.overload());
    const hashSize = resolveArtMethod(HashMap.size.overload());
    const hashPut = resolveArtMethod(HashMap.put.overload("java.lang.Object", "java.lang.Object"));
    if (!absGet || !hashGet || !absSize || !hashSize || !hashPut || !api.vm || !api["art::JavaVMExt::DecodeGlobal"]) return null;

    let methodIdxOff = -1;
    for (let off = 0; off + 2 <= spec.offset.jniCode; off += 2) {
      if (off >= spec.offset.accessFlags && off < spec.offset.accessFlags + 4) continue;
      const g = hashGet.add(off).readU16();
      const s = hashSize.add(off).readU16();
      if (g > 0 && s > 0 && g !== s && g === absGet.add(off).readU16() && s === absSize.add(off).readU16() && g !== hashPut.add(off).readU16()) {
        methodIdxOff = off;
        break;
      }
    }
    if (methodIdxOff < 0) return null;

    const hashRef = withClassHandle(HashMap, newGlobalRef);
    let dataOff = -1;
    try {
      Java.vm.perform(() => {
        withRunnableArtThread(Java.vm, Java.vm.getEnv(), (thread) => {
          const mirror = api["art::JavaVMExt::DecodeGlobal"]!(api.vm!, thread, hashRef);
          if (mirror.isNull()) return;
          const methodsPtr = ptr(mirror.add(offsets.methods).readU64().toString());
          if (methodsPtr.isNull()) return;
          const count = methodsPtr.readU32();
          for (const candidate of [4, 8, 16]) {
            const diff = hashGet.sub(methodsPtr.add(candidate)).toInt32();
            if (diff >= 0 && diff % spec.size === 0 && diff / spec.size < count) {
              dataOff = candidate;
              break;
            }
          }
        });
      });
    } finally {
      deleteGlobalRef(hashRef);
    }
    if (dataOff < 0) return null;

    const layoutBuf = Memory.alloc(32);
    [
      offsets.superClass,
      offsets.componentType,
      offsets.methods,
      offsets.virtualMethodsOffset,
      dataOff,
      spec.size,
      spec.offset.accessFlags,
      methodIdxOff,
    ].forEach((v, i) => layoutBuf.add(i * 4).writeU32(v >>> 0));
    cachedOverrideLayout = { layoutBuf, methodIdxOff };
  } catch {
    cachedOverrideLayout = null;
  }
  return cachedOverrideLayout;
}

const allocU32Array = (vals: readonly number[]): NativePointer => {
  if (vals.length === 0) return NULL;
  const buf = Memory.alloc(vals.length * 4);
  vals.forEach((v, i) => buf.add(i * 4).writeU32(v));
  return buf;
};

export function loadedSubtypesOf(baseClasses: readonly Java.Wrapper[]): SubtypeCandidate[] {
  if (baseClasses.length === 0) return [];
  const api = getApi() as ArtSubtypeApi | null;
  const offsets = getClassFieldOffsets();
  const visitClasses = api?.["art::ClassLinker::VisitClasses"];
  const classLinker = api?.artClassLinker?.address;
  const decodeGlobal = api?.["art::JavaVMExt::DecodeGlobal"];
  if (!api || api.flavor !== "art" || !api.vm || !offsets || !visitClasses || !classLinker || !decodeGlobal) return [];

  const scanner = getNativeScanner();
  const baseRefs = baseClasses.map((cls) => withClassHandle(cls, newGlobalRef));
  try {
    return (
      withClassDescriptorReader(api, (readDescriptor) => {
        const candidates: SubtypeCandidate[] = [];
        Java.vm.perform(() => {
          withRunnableArtThread(Java.vm, Java.vm.getEnv(), (thread) => {
            const supers: number[] = [];
            const ifaces: number[] = [];
            for (const ref of baseRefs) {
              const mirror = ref.isNull() ? NULL : decodeGlobal(api.vm!, thread, ref);
              if (mirror.isNull() || !mirror.shr(32).isNull()) continue;
              ((mirror.add(offsets.accessFlags).readU32() & ACC_INTERFACE) !== 0 ? ifaces : supers).push(mirror.toUInt32());
            }
            if (supers.length === 0 && ifaces.length === 0) return;

            const supersBuf = allocU32Array(supers);
            const ifacesBuf = allocU32Array(ifaces);
            let out = Memory.alloc(2048 * 4);
            let total = scanner.collectLoaded(
              visitClasses,
              classLinker,
              supersBuf,
              supers.length,
              ifacesBuf,
              ifaces.length,
              offsets.offsBuf,
              out,
              2048,
            );
            if (total > 2048) {
              out = Memory.alloc((total + 64) * 4);
              total = scanner.collectLoaded(
                visitClasses,
                classLinker,
                supersBuf,
                supers.length,
                ifacesBuf,
                ifaces.length,
                offsets.offsBuf,
                out,
                total + 64,
              );
            }

            const loaderByPtr = new Map<number, Java.Wrapper | null>();
            const addGlobalRef = api["art::JavaVMExt::AddGlobalRef"];
            for (let i = 0; i < total; i++) {
              const klassPtr = ptr(out.add(i * 4).readU32());
              const descriptor = readDescriptor(klassPtr);
              if (!descriptor || descriptor.startsWith("[")) continue;
              const loader32 = klassPtr.add(offsets.classLoader).readU32();
              let loader = loader32 ? loaderByPtr.get(loader32) : null;
              if (loader32 && loader === undefined) {
                loader = null;
                const ref = addGlobalRef?.(api.vm!, thread, ptr(loader32)) ?? NULL;
                if (!ref.isNull()) {
                  try {
                    loader = classFactoryOf(Java.cast(ref, useJavaClass("java.lang.ClassLoader"))).loader;
                  } finally {
                    deleteGlobalRef(ref);
                  }
                }
                loaderByPtr.set(loader32, loader);
              }
              candidates.push({ className: descriptorToClassName(descriptor), descriptor, loader: loader ?? null });
            }
          });
        });
        return candidates;
      }) ?? []
    );
  } finally {
    baseRefs.forEach(deleteGlobalRef);
  }
}

type DexView = { header: NativePointer; tableBase: NativePointer; dataBase: NativePointer; loader: Java.Wrapper | null };
const dexViewsCache = new WeakMap<Java.ClassFactory, DexView[]>();

function dexViewsOfLoader(loader: Java.Wrapper): DexView[] {
  const factory = classFactoryOf(loader);
  const cached = dexViewsCache.get(factory);
  if (cached) return cached;
  const views: DexView[] = [];
  try {
    const BaseDexClassLoader = useJavaClass("dalvik.system.BaseDexClassLoader");
    if (!BaseDexClassLoader.class.isInstance(loader)) return views;
    for (const element of Java.cast(loader, BaseDexClassLoader).pathList.value.dexElements.value) {
      const cookie = element.dexFile.value?.mCookie.value as Java.Wrapper | null | undefined;
      if (!cookie?.$h) continue;
      const ptrs = readLongArrayPointers(cookie.$h);
      for (let i = 1; i < ptrs.length; i++) {
        const dexPtr = ptrs[i];
        if (dexPtr.isNull()) continue;
        const header = dexPtr.add(Process.pointerSize).readPointer();
        if (header.isNull() || header.add(0x28).readU32() !== DEX_ENDIAN_CONSTANT) continue;
        const magic = header.readU32();
        if (magic === DEX_MAGIC) {
          const base = header.add(0x24).readU32() >= 0x78 ? header.sub(header.add(0x74).readU32()) : header;
          views.push({ header, tableBase: base, dataBase: base, loader: factory.loader });
        } else if (magic === CDEX_MAGIC) {
          const dataBase = dexPtr.add(3 * Process.pointerSize).readPointer();
          if (!dataBase.isNull()) views.push({ header, tableBase: header, dataBase, loader: factory.loader });
        }
      }
    }
    dexViewsCache.set(factory, views);
  } catch {}
  return views;
}

function dexDeclaresMatchingMethod(scanner: NativeScanner, view: DexView, classDataOff: number, matches: (name: string) => boolean): boolean {
  if (!classDataOff) return false;
  const methodIdsOff = view.header.add(0x5c).readU32();
  let p = view.dataBase.add(classDataOff);
  const uleb = () => {
    let v = 0;
    for (let s = 0, b: number; ; s += 7) {
      b = p.readU8();
      p = p.add(1);
      v |= (b & 0x7f) << s;
      if (!(b & 0x80)) return v >>> 0;
    }
  };
  const [sf, inf, dm, vm] = [uleb(), uleb(), uleb(), uleb()];
  for (let i = (sf + inf) * 2; i > 0; i--) uleb();
  for (const count of [dm, vm]) {
    for (let i = 0, idx = 0; i < count; i++) {
      idx += uleb();
      const flags = uleb();
      uleb();
      if (flags & ACC_ABSTRACT) continue;
      const nameIdx = view.tableBase.add(methodIdsOff + idx * 8 + 4).readU32();
      const name = scanner.dexStringBytes(view.header, view.tableBase, view.dataBase, nameIdx).readUtf8String();
      if (name && name !== "<clinit>" && matches(name)) return true;
    }
  }
  return false;
}

export type DexSubtypeScanResult = { allDescriptors: string[]; matching: SubtypeCandidate[] };

export function dexSubtypesInLoaders(
  loaders: readonly Java.Wrapper[],
  seedDescriptors: Iterable<string>,
  methodMatcher?: (dexMethodName: string) => boolean,
): DexSubtypeScanResult {
  const views = loaders.flatMap(dexViewsOfLoader).filter((v) => v.header.add(0x40).readU32() > 0 && v.header.add(0x60).readU32() > 0);
  if (views.length === 0) return { allDescriptors: [], matching: [] };

  const scanner = getNativeScanner();
  const states = views.map((view) => {
    const typeCount = view.header.add(0x40).readU32();
    const defCount = view.header.add(0x60).readU32();
    return {
      view,
      defOff: view.header.add(0x64).readU32(),
      typeOff: view.header.add(0x44).readU32(),
      isSubtype: Memory.alloc(typeCount),
      matchedDef: Memory.alloc(defCount),
      outDefs: Memory.alloc(defCount * 4),
    };
  });

  const known = new Set(seedDescriptors);
  let frontier = [...known];
  const allDescriptors: string[] = [];
  const matching: SubtypeCandidate[] = [];

  while (frontier.length > 0) {
    const encoded = frontier.map((s) => Memory.allocUtf8String(s));
    const seedPtrs = Memory.alloc(encoded.length * Process.pointerSize);
    encoded.forEach((p, i) => seedPtrs.add(i * Process.pointerSize).writePointer(p));
    const nextFrontier: string[] = [];

    for (const { view, defOff, typeOff, isSubtype, matchedDef, outDefs } of states) {
      const outCount = scanner.scanDex(view.header, view.tableBase, view.dataBase, seedPtrs, encoded.length, isSubtype, matchedDef, outDefs);
      for (let i = 0; i < outCount; i++) {
        const def = view.tableBase.add(defOff + outDefs.add(i * 4).readU32() * 32);
        const strIdx = view.tableBase.add(typeOff + def.readU32() * 4).readU32();
        const descriptor = scanner.dexStringBytes(view.header, view.tableBase, view.dataBase, strIdx).readUtf8String();
        if (!descriptor) continue;
        if (!known.has(descriptor)) {
          known.add(descriptor);
          nextFrontier.push(descriptor);
          allDescriptors.push(descriptor);
        }
        if (!methodMatcher || dexDeclaresMatchingMethod(scanner, view, def.add(24).readU32(), methodMatcher)) {
          matching.push({ className: descriptorToClassName(descriptor), descriptor, loader: view.loader });
        }
      }
    }
    frontier = nextFrontier;
  }
  return { allDescriptors, matching };
}

export function subclassesOverridingBatch(entries: readonly { baseClass: Java.Wrapper; methods: readonly Java.Method[] }[]): string[][][] {
  const results: string[][][] = entries.map(({ methods }) => methods.map(() => []));
  const api = getApi() as ArtSubtypeApi | null;
  const offsets = getClassFieldOffsets();
  const visitClasses = api?.["art::ClassLinker::VisitClasses"];
  const classLinker = api?.artClassLinker?.address;
  const decodeGlobal = api?.["art::JavaVMExt::DecodeGlobal"];
  if (!api || api.flavor !== "art" || !api.vm || !offsets || !visitClasses || !classLinker || !decodeGlobal) return results;

  const layout = getOverrideLayout(api, offsets);
  if (!layout) return results;

  const prepared: { entryIdx: number; ref: NativePointer; hooks: { mIdx: number; vtableIdx: number }[] }[] = [];
  for (let i = 0; i < entries.length; i++) {
    const { baseClass, methods } = entries[i];
    if (methods.length === 0 || String(baseClass.$className) === "java.lang.Object" || isFinalClass(baseClass)) continue;
    const hooks: { mIdx: number; vtableIdx: number }[] = [];
    methods.forEach((method, mIdx) => {
      const artMethod = resolveArtMethod(method);
      if (artMethod) hooks.push({ mIdx, vtableIdx: artMethod.add(layout.methodIdxOff).readU16() });
    });
    if (hooks.length > 0) prepared.push({ entryIdx: i, ref: withClassHandle(baseClass, newGlobalRef), hooks });
  }
  if (prepared.length === 0) return results;

  const scanner = getNativeScanner();
  try {
    withClassDescriptorReader(api, (readDescriptor) => {
      Java.vm.perform(() => {
        withRunnableArtThread(Java.vm, Java.vm.getEnv(), (thread) => {
          const supers: number[] = [];
          const starts: number[] = [0];
          const vtableIdxs: number[] = [];
          const targetByGlobalHook: { entryIdx: number; mIdx: number }[] = [];

          for (const item of prepared) {
            const mirror = item.ref.isNull() ? NULL : decodeGlobal(api.vm!, thread, item.ref);
            if (mirror.isNull() || !mirror.shr(32).isNull()) continue;
            supers.push(mirror.toUInt32());
            for (const h of item.hooks) {
              vtableIdxs.push(h.vtableIdx);
              targetByGlobalHook.push({ entryIdx: item.entryIdx, mIdx: h.mIdx });
            }
            starts.push(vtableIdxs.length);
          }
          if (supers.length === 0) return;

          const supersBuf = allocU32Array(supers);
          const startsBuf = allocU32Array(starts);
          const idxsBuf = Memory.alloc(vtableIdxs.length * 2);
          vtableIdxs.forEach((v, i) => idxsBuf.add(i * 2).writeU16(v));

          let outPairs = Memory.alloc(512 * 8);
          let total = scanner.collectOverriding(
            visitClasses,
            classLinker,
            supersBuf,
            startsBuf,
            supers.length,
            idxsBuf,
            layout.layoutBuf,
            outPairs,
            512,
          );
          if (total > 512) {
            outPairs = Memory.alloc((total + 32) * 8);
            total = scanner.collectOverriding(
              visitClasses,
              classLinker,
              supersBuf,
              startsBuf,
              supers.length,
              idxsBuf,
              layout.layoutBuf,
              outPairs,
              total + 32,
            );
          }

          const nameByKlass = new Map<number, string>();
          for (let i = 0; i < total; i++) {
            const k32 = outPairs.add(i * 8).readU32();
            const hIdx = outPairs.add(i * 8 + 4).readU32();
            let className = nameByKlass.get(k32);
            if (className === undefined) {
              const desc = readDescriptor(ptr(k32));
              className = desc && !desc.startsWith("[") ? descriptorToClassName(desc) : "";
              nameByKlass.set(k32, className);
            }
            if (!className) continue;
            const { entryIdx, mIdx } = targetByGlobalHook[hIdx];
            const list = results[entryIdx][mIdx];
            if (!list.includes(className)) list.push(className);
          }
        });
      });
    });
  } finally {
    prepared.forEach((item) => deleteGlobalRef(item.ref));
  }
  results.forEach((byMethod) => byMethod.forEach((list) => list.sort()));
  return results;
}
