const zoneStatistics = new NativeFunction(Module.getGlobalExportByName("malloc_zone_statistics"), "void", ["pointer", "pointer"]);
// `size_in_use` of malloc_statistics_t, behind the number of blocks.
const SIZE_IN_USE_OFFSET = 8;

// In bytes.
export function memoryOfIosApp(): { native: number } {
  const statistics = Memory.alloc(32);
  zoneStatistics(NULL, statistics);
  return { native: statistics.add(SIZE_IN_USE_OFFSET).readU64().toNumber() };
}
