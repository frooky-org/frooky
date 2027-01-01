import Java from "frida-java-bridge";
import { getApi, withRunnableArtThread } from "frida-java-bridge/lib/android.js";
import { compileCModule } from "../../shared/gum/cModule";
import { logger } from "../../shared/logger";
import { logTypeName } from "../../shared/logTypeName";
import { useJavaClass } from "./decoders/helpers/javaValues";
import { descriptorToClassName } from "./javaBridgeWorkarounds";
import { classFactoryOf } from "./javaClassFactories";
import { readLongArrayPointers } from "./jni";

const DEX_MAGIC = 0x0a786564;
const CDEX_MAGIC = 0x78656463;
const DEX_ENDIAN_CONSTANT = 0x12345678;
const NEWEST_DEX_VERSION = 41;

export const classNameToDescriptor = (name: string): string => `L${name.replace(/\./g, "/")};`;

// Searches the class definitions of the DEX files in memory: they also have the classes that aren't loaded yet, and reading them
// neither loads a class nor runs its static initializer. Several queries share one search, each with a bit in the masks.
const SEARCH_SOURCE = /* c */ `
#include <stdint.h>
#include <string.h>

#define ACC_INTERFACE 0x0200
#define ACC_ABSTRACT 0x0400
#define LISTED 0x80000000U

typedef struct {
  const void *vtable;
  uint64_t *dex_files;
  uint32_t capacity, count;
  uint32_t loader_off, dex_cache_off, dex_file_off;
  uint32_t class_of_classes, class_of_dex_caches;
  uint32_t is_unexpected;
} BootClassVisitor;

typedef struct {
  const uint8_t *header;
  const uint8_t *tables;
  const uint8_t *data;
  uint32_t *type_masks; /* of each type: the queries that it answers, also as the searched type itself */
  uint32_t *def_masks; /* of each class definition: the queries that it is a subtype for */
  uint32_t *found; /* the class definitions of the last search */
} Dex;

static uint16_t read_u16 (const uint8_t *p) { return (uint16_t) p[0] | ((uint16_t) p[1] << 8); }
static uint32_t read_u32 (const uint8_t *p) { return (uint32_t) p[0] | ((uint32_t) p[1] << 8) | ((uint32_t) p[2] << 16) | ((uint32_t) p[3] << 24); }

static uint32_t
read_uleb128 (const uint8_t **p)
{
  uint32_t value = 0;
  for (uint32_t shift = 0; ; shift += 7)
  {
    uint8_t b = *(*p)++;
    value |= (uint32_t) (b & 0x7f) << shift;
    if (!(b & 0x80))
      return value;
  }
}

static uint8_t
is_instance (uintptr_t object, uintptr_t klass)
{
  return object != 0 && object <= 0xffffffffULL && (object & 7) == 0 && *(const uint32_t *) object == klass;
}

/* The boot class path has no class loader whose DEX files could be listed, but each of its loaded classes knows its own. */
static uint8_t
visit_boot_class (BootClassVisitor *s, uintptr_t klass)
{
  if (!is_instance (klass, s->class_of_classes))
  {
    s->is_unexpected = 1;
    return 0;
  }
  if (*(const uint32_t *) (klass + s->loader_off) != 0)
    return 1;
  uintptr_t dex_cache = *(const uint32_t *) (klass + s->dex_cache_off);
  uint64_t dex_file = is_instance (dex_cache, s->class_of_dex_caches) ? *(const uint64_t *) (dex_cache + s->dex_file_off) : 0;
  if (dex_file == 0)
    return 1;
  for (uint32_t i = s->count; i != 0; i--)
    if (s->dex_files[i - 1] == dex_file)
      return 1;
  if (s->count != s->capacity)
    s->dex_files[s->count++] = dex_file;
  return 1;
}

/* A class of the boot class path whose fields Java has read, to compare them with what the offsets give. */
typedef struct {
  uintptr_t class_of_classes, klass, dex_cache;
  uint64_t dex_file;
} KnownClass;

/* Returns 0 if ART keeps its classes in another way. It checks that first, as nothing can catch a wrong read while ART holds a lock. */
uint32_t
collect_boot_dex_files (
    void (*visit_classes) (const void *, BootClassVisitor *),
    const void *linker,
    const KnownClass *known,
    uint64_t *dex_files, uint32_t capacity,
    uint32_t loader_off, uint32_t dex_cache_off, uint32_t dex_file_off)
{
  /* java.lang.Class is the class of all classes, also its own. */
  if (!is_instance (known->class_of_classes, known->class_of_classes) || !is_instance (known->klass, known->class_of_classes))
    return 0;
  if (*(const uint32_t *) (known->klass + loader_off) != 0 || *(const uint32_t *) (known->klass + dex_cache_off) != known->dex_cache)
    return 0;
  if (known->dex_cache == 0 || *(const uint64_t *) (known->dex_cache + dex_file_off) != known->dex_file)
    return 0;

  /* In each slot, as the one that ART calls comes after the destructors, whose number depends on the C++ ABI. */
  const void *visit = (const void *) visit_boot_class;
  const void *vtable[8] = { visit, visit, visit, visit, visit, visit, visit, visit };
  BootClassVisitor s = {
    vtable, dex_files, capacity, 0, loader_off, dex_cache_off, dex_file_off,
    (uint32_t) known->class_of_classes, *(const uint32_t *) known->dex_cache, 0
  };
  visit_classes (linker, &s);
  if (s.is_unexpected)
    return 0;
  for (uint32_t i = 0; i != s.count; i++)
    if (dex_files[i] == known->dex_file)
      return s.count;
  return 0;
}

static const char *
string_at (const Dex *dex, uint32_t index)
{
  const uint8_t *p = dex->data + read_u32 (dex->tables + read_u32 (dex->header + 0x3c) + index * 4);
  while (*p++ & 0x80)
    ;
  return (const char *) p;
}

static const uint8_t *
definition_at (const Dex *dex, uint32_t index)
{
  return dex->tables + read_u32 (dex->header + 0x64) + index * 32;
}

const char *
descriptor_of (const Dex *dex, uint32_t def_index)
{
  return string_at (dex, read_u32 (dex->tables + read_u32 (dex->header + 0x44) + read_u32 (definition_at (dex, def_index)) * 4));
}

static int32_t
find_type (const Dex *dex, const char *descriptor)
{
  uint32_t low = 0, high = read_u32 (dex->header + 0x38), string = 0xffffffffU;
  while (low < high)
  {
    uint32_t middle = low + ((high - low) >> 1);
    int order = strcmp (string_at (dex, middle), descriptor);
    if (order == 0) { string = middle; break; }
    if (order < 0) low = middle + 1; else high = middle;
  }
  if (string == 0xffffffffU)
    return -1;

  const uint8_t *types = dex->tables + read_u32 (dex->header + 0x44);
  low = 0;
  high = read_u32 (dex->header + 0x40);
  while (low < high)
  {
    uint32_t middle = low + ((high - low) >> 1), current = read_u32 (types + middle * 4);
    if (current == string) return (int32_t) middle;
    if (current < string) low = middle + 1; else high = middle;
  }
  return -1;
}

/* Whether this DEX file refers to one of the types for a new query. */
uint32_t
mark_types (const Dex *dex, const char * const *descriptors, const uint32_t *masks, uint32_t count)
{
  uint32_t is_new = 0;
  for (uint32_t i = 0; i < count; i++)
  {
    int32_t type = find_type (dex, descriptors[i]);
    if (type < 0 || (dex->type_masks[type] & masks[i]) == masks[i])
      continue;
    dex->type_masks[type] |= masks[i];
    is_new = 1;
  }
  return is_new;
}

/* Lists the definitions that are a subtype of a marked type for a new query. A type comes after its supertypes, so one pass finds all. */
uint32_t
find_subtypes (Dex *dex)
{
  uint32_t type_count = read_u32 (dex->header + 0x40), def_count = read_u32 (dex->header + 0x60), total = 0;
  for (uint8_t changed = 1; changed; )
  {
    changed = 0;
    for (uint32_t i = 0; i < def_count; i++)
    {
      const uint8_t *def = definition_at (dex, i);
      uint32_t super = read_u32 (def + 8), interfaces_off = read_u32 (def + 12);
      uint32_t mask = super < type_count ? dex->type_masks[super] : 0;
      if (interfaces_off != 0)
      {
        const uint8_t *interfaces = dex->data + interfaces_off;
        for (uint32_t k = read_u32 (interfaces); k != 0; k--)
        {
          uint16_t type = read_u16 (interfaces + 4 + (k - 1) * 2);
          if (type < type_count)
            mask |= dex->type_masks[type];
        }
      }
      mask &= ~dex->def_masks[i];
      if (mask == 0)
        continue;
      if (!(dex->def_masks[i] & LISTED))
        dex->found[total++] = i;
      dex->def_masks[i] |= mask | LISTED;
      uint32_t self = read_u32 (def);
      if (self < type_count && (dex->type_masks[self] & mask) != mask)
      {
        dex->type_masks[self] |= mask;
        changed = 1;
      }
    }
  }
  for (uint32_t i = 0; i < total; i++)
    dex->def_masks[dex->found[i]] &= ~LISTED;
  return total;
}

static uint8_t
matches (const char *text, const char *pattern)
{
  const char *star = 0, *resume = 0;
  while (*text != 0)
  {
    if (*pattern == '*') { star = pattern++; resume = text; }
    else if (*pattern == *text) { pattern++; text++; }
    else if (star != 0) { pattern = star + 1; text = ++resume; }
    else return 0;
  }
  while (*pattern == '*')
    pattern++;
  return *pattern == 0;
}

static uint8_t
is_object (const Dex *dex, uint32_t type)
{
  return strcmp (string_at (dex, read_u32 (dex->tables + read_u32 (dex->header + 0x44) + type * 4)), "Ljava/lang/Object;") == 0;
}

/* The queries of the mask for which the class can have the code of a method. The names of query q are those from name_starts[q] on. */
uint32_t
queries_with_code (const Dex *dex, uint32_t def_index, uint32_t mask, const char * const *names, const uint32_t *name_starts)
{
  const uint8_t *def = definition_at (dex, def_index);
  uint32_t super = read_u32 (def + 8), class_data_off = read_u32 (def + 24);
  if (read_u32 (def + 4) & ACC_INTERFACE)
    return 0;
  /* The first class to implement an interface can inherit the code from a superclass that doesn't. */
  uint32_t found = super < read_u32 (dex->header + 0x40) && !is_object (dex, super) ? mask & ~dex->type_masks[super] : 0;
  if (class_data_off == 0 || found == mask)
    return found;

  const uint8_t *p = dex->data + class_data_off;
  uint32_t static_fields = read_uleb128 (&p), instance_fields = read_uleb128 (&p), direct_methods = read_uleb128 (&p), virtual_methods = read_uleb128 (&p);
  for (uint32_t i = (static_fields + instance_fields) * 2 + direct_methods * 3; i != 0; i--)
    read_uleb128 (&p);
  const uint8_t *method_ids = dex->tables + read_u32 (dex->header + 0x5c);
  uint32_t method = 0;
  for (; virtual_methods != 0 && found != mask; virtual_methods--)
  {
    method += read_uleb128 (&p);
    uint32_t flags = read_uleb128 (&p);
    read_uleb128 (&p);
    if (flags & ACC_ABSTRACT)
      continue;
    const char *name = string_at (dex, read_u32 (method_ids + method * 8 + 4));
    for (uint32_t q = 0; q != 31; q++)
    {
      if (!(mask & ~found & (1U << q)))
        continue;
      for (uint32_t n = name_starts[q]; n != name_starts[q + 1]; n++)
        if (matches (name, names[n])) { found |= 1U << q; break; }
    }
  }
  return found;
}
`;

const QUERIES_PER_SEARCH = 31;

type Search = {
  cm: CModule;
  collectBootDexFiles: NativeFunction<number, [NativePointer, NativePointer, NativePointer, NativePointer, number, number, number, number]>;
  markTypes: NativeFunction<number, [NativePointer, NativePointer, NativePointer, number]>;
  findSubtypes: NativeFunction<number, [NativePointer]>;
  queriesWithCode: NativeFunction<number, [NativePointer, number, number, NativePointer, NativePointer]>;
  descriptorOf: NativeFunction<NativePointer, [NativePointer, number]>;
};
let compiled: Search | undefined;

function search(): Search {
  if (compiled) return compiled;
  const cm = compileCModule(SEARCH_SOURCE);
  return (compiled = {
    cm,
    collectBootDexFiles: new NativeFunction(
      cm.collect_boot_dex_files,
      "uint32",
      ["pointer", "pointer", "pointer", "pointer", "uint32", "uint32", "uint32", "uint32"],
      // ART handles the signal for memory that the garbage collector is moving.
      { exceptions: "propagate" },
    ),
    // It moves no DEX file, so Frida turns a signal for a damaged one into an error, which would otherwise end the app.
    markTypes: new NativeFunction(cm.mark_types, "uint32", ["pointer", "pointer", "pointer", "uint32"]),
    findSubtypes: new NativeFunction(cm.find_subtypes, "uint32", ["pointer"]),
    queriesWithCode: new NativeFunction(cm.queries_with_code, "uint32", ["pointer", "uint32", "uint32", "pointer", "pointer"]),
    descriptorOf: new NativeFunction(cm.descriptor_of, "pointer", ["pointer", "uint32"]),
  });
}

export type DexFile = {
  address: NativePointer;
  header: NativePointer;
  tables: NativePointer;
  data: NativePointer;
  loader: Java.Wrapper | null;
  isBoot: boolean;
};

const MISSING_HOOKS = "Hooks on subclasses and implementations in them can be missing";
const warnings = new Set<string>();

function warnOnce(message: string, about = ""): void {
  const key = `${message} ${about}`;
  if (warnings.has(key)) return;
  warnings.add(key);
  logger.warn(message);
}

// `address` is the one of an art::DexFile. Undefined if it has no classes.
function openDexFile(address: NativePointer, loader: Java.Wrapper | null, isBoot: boolean): DexFile | undefined {
  const header = address.add(Process.pointerSize).readPointer();
  const magic = header.readU32();
  if ((magic !== DEX_MAGIC && magic !== CDEX_MAGIC) || header.add(0x28).readU32() !== DEX_ENDIAN_CONSTANT) {
    throw new Error("its header isn't one of a DEX file");
  }
  const hasClasses = header.add(0x40).readU32() > 0 && header.add(0x60).readU32() > 0;
  if (!hasClasses) return undefined;
  let tables = header;
  let data = header;
  if (magic === CDEX_MAGIC) data = address.add(3 * Process.pointerSize).readPointer();
  // Since version 41, several DEX files can share their data.
  else if (header.add(0x24).readU32() >= 0x78) tables = data = header.sub(header.add(0x74).readU32());
  const version = header.add(4).readUtf8String(3);
  if (magic === DEX_MAGIC && Number(version) > NEWEST_DEX_VERSION) warnOnce(`frooky doesn't know version ${version} of DEX files. ${MISSING_HOOKS}`);
  const dexFile = { address, header, tables, data, loader, isBoot };
  const lastClass = header.add(0x60).readU32() - 1;
  if (![0, lastClass].every((index) => isClassDescriptor(descriptorAt(dexFile, index)))) throw new Error("its tables are somewhere else");
  return dexFile;
}

const isClassDescriptor = (descriptor: string): boolean => descriptor.startsWith("L") && descriptor.endsWith(";");

// As descriptor_of(), but it checks the indexes, and needs no compiled code.
function descriptorAt({ header, tables, data }: DexFile, classIndex: number): string {
  const entryOf = (sizeOffset: number, index: number, entrySize: number): NativePointer => {
    if (index >= header.add(sizeOffset).readU32()) throw new Error("its tables are somewhere else");
    return tables.add(header.add(sizeOffset + 4).readU32()).add(index * entrySize);
  };
  const type = entryOf(0x60, classIndex, 32).readU32();
  const text = data.add(entryOf(0x38, entryOf(0x40, type, 4).readU32(), 4).readU32());
  let lengthSize = 1;
  while (text.add(lengthSize - 1).readU8() & 0x80) lengthSize++;
  return text.add(lengthSize).readCString() ?? "";
}

export function openDexFiles(addresses: readonly NativePointer[], loader: Java.Wrapper | null, isBoot: boolean, owner: string): DexFile[] {
  const reasons: unknown[] = [];
  const dexFiles = addresses.flatMap((address) => {
    try {
      return openDexFile(address, loader, isBoot) ?? [];
    } catch (e) {
      reasons.push(e);
      return [];
    }
  });
  if (reasons.length > 0) {
    warnOnce(`Couldn't read ${reasons.length} of ${addresses.length} DEX files of ${owner}: ${reasons[0]}. ${MISSING_HOOKS}`, addresses.join());
  }
  return dexFiles;
}

const MAX_BOOT_DEX_FILES = 512;

export type BootClassOffsets = { loader: number; dexCache: number; dexFile: number };
let bootClassOffsets: BootClassOffsets | undefined;

export function offsetsOfBootClasses(): BootClassOffsets {
  if (bootClassOffsets) return bootClassOffsets;
  const Unsafe = useJavaClass("sun.misc.Unsafe");
  const theUnsafe = Unsafe.class.getDeclaredField("theUnsafe");
  theUnsafe.setAccessible(true);
  const unsafe = Java.cast(theUnsafe.get(null), Unsafe);
  const offsetOf = (className: string, field: string) => Number(unsafe.objectFieldOffset(useJavaClass(className).class.getDeclaredField(field)));
  return (bootClassOffsets = {
    loader: offsetOf("java.lang.Class", "classLoader"),
    dexCache: offsetOf("java.lang.Class", "dexCache"),
    dexFile: offsetOf("java.lang.DexCache", "dexFile"),
  });
}

type ArtClassesApi = {
  vm: NativePointer;
  artClassLinker?: { address: NativePointer };
  "art::ClassLinker::VisitClasses"?: NativePointer;
  "art::JavaVMExt::DecodeGlobal": (vm: NativePointer, thread: NativePointer, reference: NativePointer) => NativePointer;
};

// The DEX files of the loaded classes of Android itself, or undefined if this version of ART keeps its classes in another way.
export function loadedBootDexFiles(offsets: BootClassOffsets = offsetsOfBootClasses()): NativePointer[] | undefined {
  const api = getApi() as ArtClassesApi | null;
  const visitClasses = api?.["art::ClassLinker::VisitClasses"];
  const classLinker = api?.artClassLinker?.address;
  if (!visitClasses || !classLinker) return undefined;
  const { collectBootDexFiles } = search();
  const knownClass = useJavaClass("java.util.HashMap").class;
  const dexCache = Java.cast(knownClass.dexCache.value, useJavaClass("java.lang.DexCache"));
  const objects: Java.Wrapper[] = [useJavaClass("java.lang.Class").class, knownClass, dexCache];
  const known = Memory.alloc(objects.length * 8 + 8);
  known.add(objects.length * 8).writeS64(dexCache.dexFile.value);
  const addresses = Memory.alloc(MAX_BOOT_DEX_FILES * 8);
  let count = 0;
  Java.vm.perform(() => {
    // Only C code: Java code could wait for the garbage collector here, which waits for this thread.
    withRunnableArtThread(Java.vm, Java.vm.getEnv(), (thread) => {
      objects.forEach(({ $h }, i) => known.add(i * 8).writePointer(api["art::JavaVMExt::DecodeGlobal"](api.vm, thread, $h)));
      const { loader, dexCache, dexFile } = offsets;
      count = collectBootDexFiles(visitClasses, classLinker, known, addresses, MAX_BOOT_DEX_FILES, loader, dexCache, dexFile);
    });
  });
  return count === 0 ? undefined : Array.from({ length: count }, (_, i) => addresses.add(i * 8).readPointer());
}

// The first one is the OAT file.
const dexFilesOfCookie = (cookie: Java.Wrapper): NativePointer[] => readLongArrayPointers(cookie.$h).slice(1);

// Android closes a DexFile that nothing refers to.
const openedBootFiles: Java.Wrapper[] = [];

const bootClassPath = (): string[] => String(useJavaClass("java.lang.System").getProperty("java.boot.class.path")).split(":");

// Runs `read` for each file, and warns about those for which it fails.
function forEachBootFile<T>(paths: readonly string[], read: (path: string) => readonly T[]): T[] {
  const failed: string[] = [];
  const found = paths.flatMap((path) => {
    try {
      return read(path);
    } catch (e) {
      failed.push(`${path} (${e})`);
      return [];
    }
  });
  if (failed.length > 0)
    warnOnce(`Couldn't open ${failed.length} of ${paths.length} files with the classes of Android: ${failed[0]}. ${MISSING_HOOKS}`);
  return found;
}

// Not with a class loader: frooky would find it later, as one that has all classes of Android for a second time.
const openBootFiles = (paths: readonly string[]): NativePointer[] =>
  forEachBootFile(paths, (path) => {
    const file = useJavaClass("dalvik.system.DexFile").$new(path);
    openedBootFiles.push(file);
    return dexFilesOfCookie(file.mCookie.value);
  });

let allBootDexFiles: NativePointer[] | undefined;

// All DEX files of Android, opened again. This takes longer, but needs no class of ART.
export const openBootDexFiles = (): NativePointer[] => (allBootDexFiles ??= openBootFiles(bootClassPath()));

// The sizes of `classes.dex`, `classes2.dex` and so on.
function dexSizesOf(path: string): number[] {
  const file = useJavaClass("java.util.zip.ZipFile").$new(path);
  try {
    const sizes: number[] = [];
    for (let i = 1; ; i++) {
      const entry = file.getEntry(`classes${i === 1 ? "" : i}.dex`);
      if (entry === null) return sizes;
      sizes.push(Number(entry.getSize()));
    }
  } finally {
    file.close();
  }
}

const countOf = (sizes: readonly number[]): Map<number, number> =>
  sizes.reduce((counts, size) => counts.set(size, (counts.get(size) ?? 0) + 1), new Map<number, number>());

// The files of Android with a DEX file that isn't loaded, compared by the sizes: Java doesn't say which file a DEX file is from.
export function unloadedBootFiles(loaded: readonly NativePointer[], paths: readonly string[] = bootClassPath()): string[] {
  // Since version 41, several DEX files can share one entry of the file.
  const sizes = new Map<string, number>();
  for (const address of loaded) {
    const header = address.add(Process.pointerSize).readPointer();
    const isShared = header.add(0x24).readU32() >= 0x78;
    const start = isShared ? header.sub(header.add(0x74).readU32()) : header;
    sizes.set(String(start), header.add(isShared ? 0x70 : 0x20).readU32());
  }
  const files = forEachBootFile(paths, (path) => [{ path, sizes: dexSizesOf(path) }]);
  const loadedCounts = countOf([...sizes.values()]);
  const counts = countOf(files.flatMap(({ sizes }) => sizes));
  // All files with a size that is missing, if several have the same.
  return files.filter(({ sizes }) => sizes.some((size) => (loadedCounts.get(size) ?? 0) < counts.get(size)!)).map(({ path }) => path);
}

// Those of which the app had loaded no class when frooky searched first. ART lists them too once it has.
let unloadedBootDexFiles: NativePointer[] | undefined;

// By address, undefined without classes or if it can't be read. Android never unloads its own DEX files, so each is checked once.
const knownBootDexFiles = new Map<string, DexFile | undefined>();

// Those with the classes of Android itself.
export function bootDexFiles(): DexFile[] {
  // Without the C code, there is no search, however the DEX files are found.
  search();
  let addresses: NativePointer[] | undefined;
  let reason: unknown = "ART keeps its classes in an unknown way";
  try {
    addresses = loadedBootDexFiles();
    if (addresses) addresses.push(...(unloadedBootDexFiles ??= openBootFiles(unloadedBootFiles(addresses))));
  } catch (e) {
    reason = e;
  }
  if (!addresses) {
    warnOnce(`The first search for the subclasses and implementations of Android takes longer: ${reason}`);
    addresses = openBootDexFiles();
  }
  const unknown = addresses.filter((address) => !knownBootDexFiles.has(String(address)));
  for (const address of unknown) knownBootDexFiles.set(String(address), undefined);
  for (const dexFile of openDexFiles(unknown, null, true, "Android")) knownBootDexFiles.set(String(dexFile.address), dexFile);
  return addresses.flatMap((address) => knownBootDexFiles.get(String(address)) ?? []);
}

const knownDexFiles = new WeakMap<Java.ClassFactory, DexFile[]>();

export function dexFilesOf(loader: Java.Wrapper): DexFile[] {
  const factory = classFactoryOf(loader);
  const known = knownDexFiles.get(factory);
  if (known) return known;
  const addresses: NativePointer[] = [];
  const name = `class loader ${logTypeName(loader.$className)}`;
  try {
    const BaseDexClassLoader = useJavaClass("dalvik.system.BaseDexClassLoader");
    if (!BaseDexClassLoader.class.isInstance(loader)) return [];
    for (const element of Java.cast(loader, BaseDexClassLoader).pathList.value.dexElements.value) {
      const cookie = element.dexFile.value?.mCookie.value as Java.Wrapper | null | undefined;
      if (cookie?.$h) addresses.push(...dexFilesOfCookie(cookie));
    }
  } catch (e) {
    warnOnce(`Couldn't list all DEX files of ${name}: ${e}. ${MISSING_HOOKS}`);
    return openDexFiles(addresses, factory.loader, false, name);
  }
  const dexFiles = openDexFiles(addresses, factory.loader, false, name);
  knownDexFiles.set(factory, dexFiles);
  return dexFiles;
}

export type SubtypeQuery = {
  // The types whose subclasses and implementations are searched, and whether each is a class of Android itself.
  types: ReadonlyMap<string, boolean>;
  // Of the methods whose code is searched. A `*` matches any characters.
  methodNames: readonly string[];
};

export type SubtypeCandidate = { className: string; loader: Java.Wrapper | null };

export type FoundSubtypes = {
  // All of them, like the `types` of a query, as another DEX file can have subclasses of each.
  types: Map<string, boolean>;
  // Those that can have code for one of the methods.
  candidates: SubtypeCandidate[];
};

export function findSubtypes(queries: readonly SubtypeQuery[], dexFiles: readonly DexFile[]): FoundSubtypes[] {
  const found: FoundSubtypes[] = queries.map(() => ({ types: new Map(), candidates: [] }));
  for (let start = 0; start < queries.length; start += QUERIES_PER_SEARCH) {
    const end = start + QUERIES_PER_SEARCH;
    searchTogether(queries.slice(start, end), dexFiles, found.slice(start, end));
  }
  return found;
}

type Mark = { mask: number; isBoot: boolean };

// E.g. as the app has closed them. Something else can be in their memory later.
const unreadable = new WeakSet<DexFile>();

function searchTogether(queries: readonly SubtypeQuery[], dexFiles: readonly DexFile[], found: readonly FoundSubtypes[]): void {
  const { markTypes, findSubtypes, queriesWithCode, descriptorOf } = search();
  const names = textArray(queries.flatMap(({ methodNames }) => methodNames));
  const nameStarts = Memory.alloc((QUERIES_PER_SEARCH + 1) * 4);
  let start = 0;
  for (let q = 0; q <= QUERIES_PER_SEARCH; q++) {
    nameStarts.add(q * 4).writeU32(start);
    start += queries[q]?.methodNames.length ?? 0;
  }

  let marks = new Map<string, Mark>();
  const mark = (into: Map<string, Mark>, descriptor: string, mask: number, isBoot: boolean) => {
    const known = into.get(descriptor);
    if (known) known.mask |= mask;
    else into.set(descriptor, { mask, isBoot });
  };
  queries.forEach(({ types }, q) => types.forEach((isBoot, descriptor) => mark(marks, descriptor, 1 << q, isBoot)));
  // Without the searched types, as another class loader can have a second class with the name of a known subclass.
  const known = new Map<string, number>();

  const states = new Map<DexFile, { dex: NativePointer; defMasks: NativePointer; foundDefs: NativePointer; kept: NativePointer[] }>();
  const stateOf = (dexFile: DexFile) => {
    let state = states.get(dexFile);
    if (!state) {
      const [typeCount, defCount] = [0x40, 0x60].map((offset) => dexFile.header.add(offset).readU32());
      const [typeMasks, defMasks, foundDefs] = [typeCount, defCount, defCount].map((count) => Memory.alloc(count * 4));
      const fields = [dexFile.header, dexFile.tables, dexFile.data, typeMasks, defMasks, foundDefs];
      const dex = Memory.alloc(fields.length * Process.pointerSize);
      fields.forEach((field, i) => dex.add(i * Process.pointerSize).writePointer(field));
      states.set(dexFile, (state = { dex, defMasks, foundDefs, kept: [typeMasks] }));
    }
    return state;
  };

  const searchIn = (dexFile: DexFile, next: Map<string, Mark>, { descriptors, masks, count }: ReturnType<typeof markArrays>) => {
    if (count === 0) return;
    const { dex, defMasks, foundDefs } = stateOf(dexFile);
    if (markTypes(dex, descriptors.array, masks, count) === 0) return;
    const total = findSubtypes(dex);
    for (let i = 0; i < total; i++) {
      const def = foundDefs.add(i * 4).readU32();
      const descriptor = descriptorOf(dex, def).readUtf8String()!;
      const knownMask = known.get(descriptor) ?? 0;
      const added = defMasks.add(def * 4).readU32() & ~knownMask;
      if (added === 0) continue;
      known.set(descriptor, knownMask | added);
      mark(next, descriptor, added, dexFile.isBoot);
      const withCode = queriesWithCode(dex, def, added, names.array, nameStarts);
      for (let q = 0; q < queries.length; q++) {
        if (!(added & (1 << q))) continue;
        found[q].types.set(descriptor, dexFile.isBoot);
        if (withCode & (1 << q)) found[q].candidates.push({ className: descriptorToClassName(descriptor), loader: dexFile.loader });
      }
    }
  };

  // A type of one DEX file can have subtypes in the others.
  while (marks.size > 0) {
    const next = new Map<string, Mark>();
    const ofApp = markArrays([...marks]);
    // No class of Android itself extends one of the app.
    const ofBoot = markArrays([...marks].filter(([, { isBoot }]) => isBoot));
    for (const dexFile of dexFiles) {
      if (unreadable.has(dexFile)) continue;
      try {
        searchIn(dexFile, next, dexFile.isBoot ? ofBoot : ofApp);
      } catch (e) {
        unreadable.add(dexFile);
        const owner = dexFile.isBoot ? "Android" : `class loader ${logTypeName(String(dexFile.loader?.$className))}`;
        warnOnce(
          `Couldn't search a DEX file of ${owner}: ${e}. Hooks on subclasses and implementations in it can be missing`,
          String(dexFile.address),
        );
      }
    }
    marks = next;
  }
}

type TextArray = { array: NativePointer; texts: NativePointer[] };

function textArray(texts: readonly string[]): TextArray {
  const pointers = texts.map((text) => Memory.allocUtf8String(text));
  const array = Memory.alloc(Math.max(1, pointers.length) * Process.pointerSize);
  pointers.forEach((pointer, i) => array.add(i * Process.pointerSize).writePointer(pointer));
  return { array, texts: pointers };
}

function markArrays(marks: readonly [string, Mark][]): { descriptors: TextArray; masks: NativePointer; count: number } {
  const masks = Memory.alloc(Math.max(1, marks.length) * 4);
  marks.forEach(([, { mask }], i) => masks.add(i * 4).writeU32(mask));
  return { descriptors: textArray(marks.map(([descriptor]) => descriptor)), masks, count: marks.length };
}
