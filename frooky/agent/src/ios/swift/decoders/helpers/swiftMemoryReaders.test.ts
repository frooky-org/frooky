import ObjC from "frida-objc-bridge";
import Swift from "frida-swift-bridge";
import type { Metadata } from "frida-swift-bridge/abi";
import { getUnlabelledTupleTypeMetadata, metadataFor, metadataOf } from "frida-swift-bridge/abi";
import { bytesToString } from "../../../../shared/bytes";
import type { SwiftHashTable } from "../../swiftBridgeWorkarounds";
import { instanceFromJSNoJit, SwiftArray } from "../../swiftBridgeWorkarounds";
import { plainReaderOf, SwiftData } from "./swiftMemoryReaders";

function swiftMetadata(typeName: string): Metadata {
  const type = Swift.type(typeName);
  if (type === null) throw new Error(`no Swift type ${typeName}`);
  return metadataOf(type);
}

const optionalMetadata = (wrapped: string | Metadata): Metadata =>
  metadataFor("Swift.Optional", [typeof wrapped === "string" ? swiftMetadata(wrapped) : wrapped])!;

const arrayMetadata = (element: string | Metadata, type = "Swift.Array") =>
  metadataFor(type, [typeof element === "string" ? swiftMetadata(element) : element])!;

const read = (metadata: Metadata, address: NativePointer) => plainReaderOf(metadata)!(address);

function dataFromNSData(text: string): NativePointer {
  const fromNSData = new NativeFunction(
    Module.getGlobalExportByName("$s10Foundation4DataV36_unconditionallyBridgeFromObjectiveCyACSo6NSDataCSgFZ"),
    ["pointer", "pointer"],
    ["pointer"],
  );
  const nsData = ObjC.classes.NSString.stringWithString_(text).dataUsingEncoding_(4).retain();
  const [first, second] = fromNSData(nsData.handle);
  const data = Memory.alloc(16).writePointer(first);
  data.add(8).writePointer(second);
  return data;
}

const text = (data: SwiftData, maxLength = 100) => {
  const [bytes, truncated] = data.bytes(maxLength);
  return bytesToString(bytes) + (truncated ? "..." : "");
};

describe("swiftMemoryReaders", () => {
  it("reads Data kept in its two words, Data on the heap, a slice of it and empty Data, up to maxLength bytes", () => {
    const inWords = dataFromNSData("frooky");
    const onHeap = dataFromNSData("frooky reads the bytes of Data");
    const slice = Memory.dup(onHeap, 16).writeS32(7);
    slice.add(4).writeS32(12);
    const range = Memory.alloc(32);
    range.add(0x10).writeS64(13);
    range.add(0x18).writeS64(22);
    const large = Memory.dup(onHeap, 16).writePointer(range);
    large.add(8).writePointer(onHeap.add(8).readPointer().and(ptr("0x3fffffffffffffff")).or(ptr("0x8000000000000000")));

    expect([inWords, onHeap].map((data) => data.add(15).readU8() >> 6)).toEqual([0, 1]);
    expect([
      text(new SwiftData(inWords)),
      text(new SwiftData(onHeap)),
      text(new SwiftData(onHeap), 6),
      text(new SwiftData(slice)),
      text(new SwiftData(large)),
      text(new SwiftData(dataFromNSData(""))),
    ]).toEqual(["frooky", "frooky reads the bytes of Data", "frooky...", "reads", "the bytes", ""]);
  });

  it("reads a String with a NUL character, in its two words, on the heap and as an NSString", () => {
    const stringOf = (flags: number, storage: NativePointer, length: number) => {
      const string = Memory.alloc(16).writeU64(length);
      string.add(7).writeU8(0x10);
      string.add(8).writePointer(storage);
      string.add(15).writeU8(flags);
      return string;
    };
    const inWords = Memory.alloc(16).writeByteArray([0x61, 0, 0x62]);
    inWords.add(15).writeU8(0xe3);
    const utf8 = [0x66, 0x72, 0x6f, 0x6f, 0x6b, 0x79, 0, 0xc3, 0xbc, 0xf0, 0x9f, 0x93, 0xb1, 0];
    const onHeap = Memory.alloc(64);
    onHeap.add(32).writeByteArray(utf8);
    const data = ObjC.classes.NSData.dataWithBytes_length_(onHeap.add(32), utf8.length);
    const nsString = ObjC.classes.NSString.alloc().initWithData_encoding_(data, 4);

    const strings = [inWords, stringOf(0x80, onHeap, utf8.length), stringOf(0x40, nsString.handle, 11)];
    const texts = strings.map((string) => read(swiftMetadata("Swift.String"), string));
    nsString.release();
    expect(texts).toEqual(["a\0b", "frooky\0ü📱\0", "frooky\0ü📱\0"]);
  });

  it("reads only the elements asked for, each at its stride", () => {
    const pairs = instanceFromJSNoJit(arrayMetadata("MASTestApp.MastgMixed"), [
      { ratio: 0.5, count: int64(1) },
      { ratio: 1.5, count: int64(2) },
    ]);
    const bytes = instanceFromJSNoJit(arrayMetadata("Swift.UInt8"), [1, 2, 3]);
    try {
      const pairArray = read(pairs.metadata, pairs.handle) as SwiftArray;
      const byteArray = read(bytes.metadata, bytes.handle) as SwiftArray;
      const contiguous = read(arrayMetadata("Swift.UInt8", "Swift.ContiguousArray"), bytes.handle) as SwiftArray;

      expect([pairArray.elementType, pairArray.count, pairArray.elements(1)]).toEqual([
        "MASTestApp.MastgMixed",
        2,
        [{ ratio: 0.5, count: int64(1) }],
      ]);
      expect([pairArray.elements(2)[1], byteArray.elements(2), contiguous.elements(5)]).toEqual([{ ratio: 1.5, count: int64(2) }, [1, 2], [1, 2, 3]]);
    } finally {
      pairs.dispose();
      bytes.dispose();
    }
  });

  it("reads an unsigned number in the upper half of its range as a positive one", () => {
    const values: [string, number][] = [
      ["Swift.UInt8", 255],
      ["Swift.UInt16", 65535],
      ["Swift.UInt32", 4294967295],
    ];
    for (const [type, value] of values) expect([type, read(swiftMetadata(type), Memory.alloc(8).writeU64(value))]).toEqual([type, value]);
  });

  it("reads an Optional, whether nil takes a byte of its own or a value the payload can't have", () => {
    const readOptional = (wrapped: string | Metadata, value: any) => {
      const instance = instanceFromJSNoJit(optionalMetadata(wrapped), value === null ? null : { some: value });
      try {
        const result = read(instance.metadata, instance.handle);
        return result instanceof SwiftArray ? result.elements(5) : result;
      } finally {
        instance.dispose();
      }
    };
    const values: [string | Metadata, unknown][] = [
      ["Swift.Int", int64(-3)],
      ["Swift.UInt8", 255],
      ["Swift.Float", 2.5],
      ["Swift.Bool", true],
      ["Swift.Bool", false],
      [arrayMetadata("Swift.Int8"), [-1, 2]],
    ];

    for (const [wrapped, value] of values) expect([readOptional(wrapped, value), readOptional(wrapped, null)]).toEqual([value, null]);
    // The text of a String can be the "none" that stands for nil elsewhere.
    expect([readOptional("Swift.String", "none"), readOptional("Swift.String", null)]).toEqual([{ some: "none" }, null]);
    expect(readOptional("Foundation.Data", null)).toBeNull();
  });

  it("reads only the entries asked for of a hash table, in the order of its buckets", () => {
    const [keys, values, storage] = [Memory.alloc(64 * 8), Memory.alloc(64), Memory.alloc(0x48)];
    const buckets = [1, 33, 63];
    for (const bucket of buckets) {
      keys.add(bucket * 8).writeS64(bucket);
      values.add(bucket).writeU8(bucket + 100);
    }
    storage.add(0x10).writeS64(buckets.length);
    storage.add(0x20).writeS8(6);
    storage.add(0x30).writePointer(keys);
    storage.add(0x38).writePointer(values);
    storage.add(0x40).writeU32(1 << 1);
    storage.add(0x44).writeU32(((1 << 1) | (1 << 31)) >>> 0);
    const type = metadataFor("Swift.Dictionary", [swiftMetadata("Swift.Int"), swiftMetadata("Swift.UInt8")])!;

    const table = read(type, Memory.alloc(8).writePointer(storage)) as SwiftHashTable;

    expect([table.count, table.keyType, table.valueType]).toEqual([3, "Swift.Int", "Swift.UInt8"]);
    expect(table.entries(2)).toEqual([
      [int64(1), 101],
      [int64(33), 133],
    ]);
    expect(table.entries(10)[2]).toEqual([int64(63), 163]);
  });

  it("gives the NSSet behind a Set that Objective-C code made", () => {
    const nsSet = ObjC.classes.NSSet.setWithObject_("frooky").retain();
    const word = Memory.alloc(8).writePointer(nsSet.handle.or(ptr("0x4000000000000000")));

    const table = read(metadataFor("Swift.Set", [swiftMetadata("Swift.String")])!, word) as SwiftHashTable;

    expect([table.objcCollection!.equals(nsSet.handle), table.count]).toEqual([true, 0]);
  });

  it("reads structs, tuples and enums with one, several or no payloads, also in an Optional", () => {
    const values: [string | Metadata, any][] = [
      ["MASTestApp.MastgMixed", { ratio: 0.5, count: int64(1) }],
      [getUnlabelledTupleTypeMetadata([swiftMetadata("Swift.Int8"), swiftMetadata("Swift.Double")]), [-1, 2.5]],
      ["MASTestApp.MastgColor", "green"],
      ["MASTestApp.MastgPayload", { ratio: 1.5 }],
      ["MASTestApp.MastgPayload", { number: int64(7) }],
      ["Swift.UnicodeDecodingResult", "emptyInput"],
      ["Swift.UnicodeDecodingResult", "error"],
      ["Swift.UnicodeDecodingResult", { scalarValue: { _value: 65 } }],
    ];

    for (const [type, value] of values) {
      const metadata = typeof type === "string" ? swiftMetadata(type) : type;
      const optional = optionalMetadata(metadata);
      const [plain, some, none] = [
        instanceFromJSNoJit(metadata, value),
        instanceFromJSNoJit(optional, { some: value }),
        instanceFromJSNoJit(optional, null),
      ];
      expect(read(metadata, plain.handle)).toEqual(value);
      expect(read(optional, some.handle)).toEqual(Array.isArray(value) ? value : { some: value });
      expect(read(optional, none.handle)).toBeNull();
      for (const instance of [plain, some, none]) instance.dispose();
    }
  });

  it("reads the payload of an enum without the bits in it that say which case it is", () => {
    const data = dataFromNSData("frooky reads the bytes of Data");
    const storage = data.add(8).readPointer().and(ptr("0x3fffffffffffffff"));

    expect(read(swiftMetadata("Foundation.Data._Representation"), data)).toEqual({
      slice: { slice: { lowerBound: 0, upperBound: 30 }, storage },
    });
  });

  it("leaves other types to the bridge", () => {
    const others = [swiftMetadata("Foundation.URL"), optionalMetadata(optionalMetadata("Swift.Int"))];
    expect(others.map(plainReaderOf)).toEqual([undefined, undefined]);
  });
});
