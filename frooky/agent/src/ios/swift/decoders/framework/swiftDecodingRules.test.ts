import ObjC from "frida-objc-bridge";
import { logger } from "../../../../shared/logger";
import type { SwiftObject, SwiftValue } from "frida-swift-bridge";
import Swift from "frida-swift-bridge";
import type { Metadata } from "frida-swift-bridge/abi";
import {
  asSwiftObject,
  ClassInstance,
  enumerateTupleElements,
  getUnlabelledTupleTypeMetadata,
  MetadataKind,
  metadataFor,
  metadataOf,
  readValue,
  resolveTypeByMangledName,
  setEnumTag,
  ValueInstance,
} from "frida-swift-bridge/abi";
import { MAX_DEPTH_MARKER } from "../../../../shared/decoders/framework/expansionLimit";
import { DEFAULT_DECODER_SETTINGS } from "../../../../shared/defaultValues";
import type { DecoderSettings } from "../../../../shared/frookySettings";
import { decodeImportedCMemory, importedCKindOf } from "../../../native/decoders/helpers/importedCTypes";
import { instanceFromJSNoJit, resolveSwiftType } from "../../swiftBridgeWorkarounds";
import { findTypeMethods } from "../../swiftMethodSymbols";
import { SwiftDecoderResolver } from "./swiftDecoderResolver";
import { plainReaderOf } from "../helpers/swiftMemoryReaders";
import { nameOfType } from "../helpers/swiftMetadata";
import { baseTypeOf } from "../helpers/swiftValueTypes";

function swiftMetadata(typeName: string): Metadata {
  const type = Swift.type(typeName);
  if (type === null) throw new Error(`no Swift type ${typeName}`);
  return metadataOf(type);
}

const optionalMetadata = (wrapped: string | Metadata): Metadata =>
  metadataFor("Swift.Optional", [typeof wrapped === "string" ? swiftMetadata(wrapped) : wrapped])!;

const tupleMetadata = (...elementTypes: string[]): Metadata => getUnlabelledTupleTypeMetadata(elementTypes.map(swiftMetadata));

// What a hook gets for the value at an address: decodeBorrowedValue() of frida-swift-bridge, which it doesn't export.
function hookValueAt(metadata: Metadata, address: NativePointer): unknown {
  if (metadata.kind === MetadataKind.Tuple) {
    return [...enumerateTupleElements(metadata)].map(({ type, offset }) => hookValueAt(type, address.add(offset)));
  }
  if (metadata.kind === MetadataKind.Class) return asSwiftObject(new ClassInstance(address.readPointer()));
  if (metadata.kind === MetadataKind.ObjCClassWrapper) return address.readPointer();
  if (!metadata.valueWitnesses.isPOD && metadata.kind !== MetadataKind.Existential) {
    return asSwiftObject(ValueInstance.borrow(metadata, address));
  }
  return readValue(metadata, address);
}

const decoderFor = (type: string, settings: Partial<DecoderSettings> = {}) =>
  new SwiftDecoderResolver({ type, settings: { ...DEFAULT_DECODER_SETTINGS, ...settings } }).resolveDecoder();

// Decodes a value that JavaScript writes. `metadata` is its type where `type` isn't the full name of one, e.g. for `Int?`.
function decode(type: string, value: SwiftValue, settings: Partial<DecoderSettings> = {}, metadata: string | Metadata = type): unknown {
  const valueType = typeof metadata === "string" ? swiftMetadata(metadata) : metadata;
  const instance = instanceFromJSNoJit(valueType, value);
  try {
    return decoderFor(type, settings).decode(hookValueAt(valueType, instance.handle)).value;
  } finally {
    instance.dispose();
  }
}

// Decodes an imported C value as its hook reads it from memory.
function decodeImported(type: string, address: NativePointer, settings: Partial<DecoderSettings> = {}): unknown {
  return decoderFor(type, settings).decode(decodeImportedCMemory(importedCKindOf(baseTypeOf(type))!, address)).value;
}

const cgFloatType = () => ["CoreGraphics.CGFloat", "CoreFoundation.CGFloat", "Foundation.CGFloat"].find((name) => Swift.type(name) !== null)!;

// Functions of MastgTest in the target app, for values that JavaScript can't write.
const APP_VALUES = {
  textData: "Foundation.Data",
  binaryData: "Foundation.Data",
  base64Data: "Foundation.Data",
  url: "Foundation.URL",
  intSet: "Swift.Set<Swift.Int>",
  dictionary: "Swift.Dictionary<Swift.String, Swift.Int>",
  box: "MASTestApp.MastgBox",
};

function withAppValue<T>(name: keyof typeof APP_VALUES, use: (hookValue: unknown) => T): T {
  const metadata = swiftMetadata(APP_VALUES[name]);
  // A debug build has its code in MASTestApp.debug.dylib.
  const methods = Process.enumerateModules()
    .filter((module) => module.name.startsWith("MASTestApp"))
    .flatMap((module) => findTypeMethods(module, "MASTestApp.MastgTest"));
  const { address } = methods.find((method) => method.name.startsWith(`MASTestApp.MastgTest.${name}(`))!;
  // Swift returns these in x0 and x1, but a URL in memory at x8, as its layout isn't fixed. So does C for a struct of 4 words.
  const words = new NativeFunction(address, Array(name === "url" ? 4 : 2).fill("uint64") as any, [])() as unknown as UInt64[];
  const storage = Memory.alloc(words.length * 8);
  words.forEach((word, i) => storage.add(i * 8).writeU64(word));
  const instance = metadata.kind === MetadataKind.Class ? undefined : ValueInstance.adopt(metadata, storage);
  try {
    return use(hookValueAt(metadata, storage));
  } finally {
    instance?.dispose();
  }
}

const kept: NativePointer[] = [];

// An array whose elements are written to memory, as JavaScript can't write all types.
function arrayOf(element: Metadata, ...elements: ((address: NativePointer) => void)[]): unknown {
  const { stride } = element.typeLayout;
  const storage = Memory.alloc(0x20 + elements.length * stride);
  storage.add(0x10).writeS64(elements.length);
  elements.forEach((write, i) => write(storage.add(0x20 + i * stride)));
  kept.push(storage);
  return plainReaderOf(metadataFor("Swift.Array", [element])!)!(Memory.alloc(Process.pointerSize).writePointer(storage));
}

// `Any` keeps a value of up to three words in itself, with its type behind them.
const anyOf = (type: Metadata, write: (address: NativePointer) => void) => (address: NativePointer) => {
  write(address);
  address.add(3 * Process.pointerSize).writePointer(type.handle);
};

const decodeAppValue = (type: string, name: keyof typeof APP_VALUES, settings?: Partial<DecoderSettings>): unknown =>
  withAppValue(name, (hookValue) => decoderFor(type, settings).decode(hookValue).value);

describe("ruleFor()", () => {
  describe("standard library values", () => {
    it("decodes integers, those beyond 2^53 as decimal strings, a Bool, a Double and a Float", () => {
      expect([
        decode("Swift.Int", int64(-1)),
        decode("Swift.Int64", int64("9223372036854775807")),
        decode("Swift.UInt64", uint64("18446744073709551615")),
        decode("Swift.UInt", uint64("0x8A0A0A0A0A0A0A01")),
        decode("Swift.Int32", -2147483648),
        decode("Swift.Int16", -4),
        decode("Swift.UInt8", 250),
        decode("Swift.Bool", true),
        decode("Swift.Double", 3.141592653589793),
        decode("Swift.Float", 2.5),
      ]).toEqual([-1, "9223372036854775807", "18446744073709551615", "9946773765235542529", -2147483648, -4, 250, true, 3.141592653589793, 2.5]);
    });

    it("shows a Double or Float without a JSON number as Swift writes it", () => {
      expect([decode("Swift.Double", NaN), decode("Swift.Float", Infinity), decode("Swift.Double", -Infinity)]).toEqual(["nan", "inf", "-inf"]);
    });

    it("decodes an Int128 as a decimal string and a raw pointer as its address", () => {
      expect([decode("Swift.Int128", -170141183460469231731687303715884105728n), decode("Swift.UnsafeRawPointer", ptr("0x1234"))]).toEqual([
        "-170141183460469231731687303715884105728",
        "0x1234",
      ]);
    });

    it("decodes a String kept in its two words and one on the heap, up to maxLength characters, and a Character", () => {
      expect([
        decode("Swift.String", "frooky"),
        decode("Swift.String", "Welcome OWASP MASCon"),
        decode("Swift.String", "Welcome OWASP MASCon", { maxLength: 7 }),
        decode("Swift.Character", { _str: "A" }),
        decode("Swift.String", "üüü", { maxLength: 2 }),
        decode("Swift.Character", { _str: "ü" }, { maxLength: 1 }),
      ]).toEqual(["frooky", "Welcome OWASP MASCon", "Welcome...", "A", "üü...", "ü"]);
    });

    it("decodes an Optional as its value and nil as null, also an Optional of an Optional", () => {
      const optionalInt = optionalMetadata("Swift.Int");

      expect([
        decode("Swift.Int?", { some: int64(3) }, {}, optionalInt),
        decode("Swift.Int?", null, {}, optionalInt),
        decode("Swift.String?", { some: "frooky" }, {}, optionalMetadata("Swift.String")),
        decode("Swift.String?", null, {}, optionalMetadata("Swift.String")),
        decode("Swift.Int??", { some: { some: int64(3) } }, {}, optionalMetadata(optionalInt)),
        decode("Swift.Int??", { some: null }, {}, optionalMetadata(optionalInt)),
      ]).toEqual([3, null, "frooky", null, 3, null]);
    });

    it("decodes a tuple by its element types, as an object only if every element has a label", () => {
      const intDouble = tupleMetadata("Swift.Int", "Swift.Double");

      expect([
        decode("(Swift.Int, Swift.Double)", [int64(-1), 2.5], {}, intDouble),
        decode("(code: Int, ratio: Double)", [int64(-1), 2.5], {}, intDouble),
        decode("(code: Int, Double)", [int64(-1), 2.5], {}, intDouble),
        decode("(name: String, isAdmin: Bool)", ["admin", true], {}, tupleMetadata("Swift.String", "Swift.Bool")),
      ]).toEqual([[-1, 2.5], { code: -1, ratio: 2.5 }, [-1, 2.5], { name: "admin", isAdmin: true }]);
    });

    it("decodes an Array element by element, up to maxItems, and an Array in an Array up to maxDepth", () => {
      expect([
        decode("[Int]", [int64(1), int64(2), int64(3)], { maxItems: 2 }, "Swift.Array<Swift.Int>"),
        decode("[String]", ["a", "frooky"], {}, "Swift.Array<Swift.String>"),
        decode("[Character]", [{ _str: "x" }, { _str: "y" }], {}, "Swift.Array<Swift.Character>"),
        decode("[[Int]]", [[int64(1)]], { maxDepth: 1 }, "Swift.Array<Swift.Array<Swift.Int>>"),
      ]).toEqual([[1, 2, "[truncated at 2]"], ["a", "frooky"], ["x", "y"], [MAX_DEPTH_MARKER]]);
    });

    it("decodes the numbers of an Array as it does one on its own", () => {
      expect([
        decode("[UInt64]", [uint64(1), uint64("18446744073709551615")], {}, "Swift.Array<Swift.UInt64>"),
        decode("[Double]", [1.5, NaN], {}, "Swift.Array<Swift.Double>"),
        decode("[UInt32]", [1, 4294967295], {}, "Swift.Array<Swift.UInt32>"),
        decode("[Bool]", [true, false], {}, "Swift.Array<Swift.Bool>"),
        decode(`[${cgFloatType()}]`, [{ native: 12.5 }], {}, `Swift.Array<${cgFloatType()}>`),
        decode("[Int]", [], {}, "Swift.Array<Swift.Int>"),
      ]).toEqual([[1, "18446744073709551615"], [1.5, "nan"], [1, 4294967295], [true, false], [12.5], []]);
    });

    it("decodes an Array of UInt8 as bytes, as a Data, and one by one with `decoder: elements`", () => {
      const settings: Partial<DecoderSettings>[] = [
        {},
        { byteFormat: "hex" },
        { maxLength: 1 },
        { decoder: "hex" },
        { decoder: "string" },
        { decoder: "sha256" },
        { decoder: "elements" },
        { decoder: { constant: { H: 72 } } },
      ];
      const shown = settings.map((setting) => decode("[UInt8]", [72, 105], setting, "Swift.Array<Swift.UInt8>"));

      expect(shown).toEqual([
        ...["Hi", "0x4869", "H...", "0x4869", "Hi"],
        { sha256: "3639efcd08abb273b1619e82e78c29a7df02c1051b1820e99fc395dcaa3326b8" },
        [72, 105],
        ["H", 105],
      ]);
      expect([[], [0, 255]].map((bytes) => decode("[UInt8]", bytes, {}, "Swift.Array<Swift.UInt8>"))).toEqual(["", "0x00ff"]);
      expect(decode("[UInt8]", [0, 255], { decoder: "elements" }, "Swift.Array<Swift.UInt8>")).toEqual([0, 255]);
      expect(decode("[Int8]", [72], {}, "Swift.Array<Swift.Int8>")).toEqual([72]);
    });

    it("names no type for a number of which only the bridge knows the type", () => {
      expect([5, 1.5, int64(5), uint64(5)].map((value) => decoderFor("Any").decode(value).value)).toEqual([5, 1.5, 5, 5]);
      expect(decoderFor("Any", { decoder: "hex" }).decode(255).value).toBe("0xff");
    });

    it("keeps no reference to a URL it decoded", () => {
      const retainCount = new NativeFunction(Module.getGlobalExportByName("swift_retainCount"), "size_t", ["pointer"]);
      const decoder = decoderFor("Foundation.URL");

      const counts = withAppValue("url", (value) => {
        const storage = (value as { $handle: NativePointer }).$handle.readPointer();
        const before = Number(retainCount(storage));
        for (let i = 0; i < 10; i++) decoder.decode(value);
        return [before, Number(retainCount(storage))];
      });

      expect(counts[1]).toBe(counts[0]);
    });

    it("shows a C struct by its fields, not as the NSValue it converts to", () => {
      const size = { width: 1.5, height: 2 };

      expect(decode("__C.CGSize", { width: { native: 1.5 }, height: { native: 2 } })).toEqual(size);
    });

    it("decodes a Set and a Dictionary", () => {
      expect([decodeAppValue("Swift.Set<Swift.Int>", "intSet"), decodeAppValue("[String: Int]", "dictionary")]).toEqual([[7], { port: 8080 }]);
    });

    it("doesn't say that a Set or a Dictionary is cut if it has exactly maxItems", () => {
      const settings = { maxItems: 1 };
      expect([decodeAppValue("Swift.Set<Swift.Int>", "intSet", settings), decodeAppValue("[String: Int]", "dictionary", settings)]).toEqual([
        [7],
        { port: 8080 },
      ]);
    });

    it("decodes an Array that Objective-C code made by the elements of its NSArray", () => {
      const array = ObjC.classes.NSArray.arrayWithObject_(ObjC.classes.NSProcessInfo.processInfo().processName());
      const ofObjc = array.handle.or(ptr("0x4000000000000000"));
      const value = plainReaderOf(metadataFor("Swift.Array", [swiftMetadata("Swift.String")])!)!(
        Memory.alloc(Process.pointerSize).writePointer(ofObjc),
      );

      const processName = String(ObjC.classes.NSProcessInfo.processInfo().processName());
      expect(decoderFor("[String]").decode(value).value).toEqual([{ type: "NSString", value: processName }]);
    });

    it("decodes a Set and a Dictionary that Objective-C code made by the entries of its NSSet and NSDictionary", () => {
      const text = ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String("frooky"));
      const collections: [string, ObjC.Object][] = [
        ["Swift.Set<Swift.String>", ObjC.classes.NSSet.setWithObject_(text)],
        ["Swift.Dictionary<Swift.String, Swift.String>", ObjC.classes.NSDictionary.dictionaryWithObject_forKey_(text, text)],
      ];

      const decoded = collections.map(([type, { handle }]) => {
        const word = Memory.alloc(Process.pointerSize).writePointer(handle.or(ptr("0x4000000000000000")));
        return decoderFor(type).decode(plainReaderOf(swiftMetadata(type))!(word)).value;
      });

      const shown = { type: "NSString", value: "frooky" };
      expect(decoded).toEqual([[shown], { frooky: shown }]);
    });
  });

  describe("Foundation and CoreGraphics values", () => {
    it("decodes a Date as ISO 8601 from its seconds since 2001, and a CGFloat as its number", () => {
      expect([
        decode("Foundation.Date", { _time: 1.5 }),
        decode("Foundation.Date", { _time: -978307200 }),
        decode("Foundation.Date?", { some: { _time: 0 } }, {}, optionalMetadata("Foundation.Date")),
        decode(cgFloatType(), { native: 12.5 }),
      ]).toEqual(["2001-01-01T00:00:01.500Z", "1970-01-01T00:00:00.000Z", "2001-01-01T00:00:00.000Z", 12.5]);
    });

    it("decodes Data according to byteFormat, up to maxLength bytes, and a URL as its absolute string, up to maxLength characters", () => {
      expect([
        decodeAppValue("Foundation.Data", "textData"),
        decodeAppValue("Foundation.Data", "textData", { maxLength: 3 }),
        decodeAppValue("Foundation.Data", "binaryData"),
        decodeAppValue("Foundation.Data", "textData", { byteFormat: "hex" }),
        decodeAppValue("Foundation.Data", "binaryData", { byteFormat: "string" }),
        decodeAppValue("Foundation.URL", "url"),
        decodeAppValue("Foundation.URL", "url", { maxLength: 11 }),
      ]).toEqual(["frooky", "fro...", "0x00ff41", "0x66726f6f6b79", "..A", "https://mas.owasp.org/MASTG/", "https://mas..."]);
    });
  });

  describe("values of the app's own types", () => {
    it("decodes a struct as an object of its fields, also a struct in a struct, up to maxDepth", () => {
      const labeled = { mixed: { ratio: 0.5, count: int64(8) }, name: "frooky" };

      expect([
        decode("MASTestApp.MastgMixed", { ratio: 0.5, count: int64(8) }),
        decode("MASTestApp.MastgPair32", { a: -3, b: 7 }),
        decode("MASTestApp.MastgFlags", { on: true, level: -2, ratio: 2.5 }),
        decode("MASTestApp.MastgLabeled", labeled),
        decode("MASTestApp.MastgLabeled", labeled, { maxDepth: 1 }),
      ]).toEqual([
        { ratio: 0.5, count: 8 },
        { a: -3, b: 7 },
        { on: true, level: -2, ratio: 2.5 },
        { mixed: { ratio: 0.5, count: 8 }, name: "frooky" },
        { mixed: MAX_DEPTH_MARKER, name: "frooky" },
      ]);
    });

    it("decodes an Optional in a field as its value, and nil as null", () => {
      // A struct with one field of the type that it is generic over.
      const fieldOf = (wrapped: string, value: SwiftValue) => {
        const type = metadataFor("Swift.CollectionOfOne", [optionalMetadata(wrapped)])!;
        return (decode(nameOfType(type), { _element: value }, {}, type) as { _element: unknown })._element;
      };

      expect([
        fieldOf("MASTestApp.MastgMixed", { some: { ratio: 0.5, count: int64(8) } }),
        fieldOf("MASTestApp.MastgMixed", null),
        fieldOf("Swift.String", { some: "frooky" }),
        fieldOf("Swift.String", null),
        fieldOf("Swift.Int", { some: int64(3) }),
      ]).toEqual([{ ratio: 0.5, count: 8 }, null, "frooky", null, 3]);
    });

    it("decodes a URL in a case of an enum", () => {
      const result = metadataFor("Swift.Result", ["Foundation.URL", "MASTestApp.MastgLoginError"].map(swiftMetadata))!;
      withAppValue("url", (value) => {
        const memory = Memory.alloc(result.typeLayout.stride);
        Memory.copy(memory, (value as SwiftObject).$handle, swiftMetadata("Foundation.URL").typeLayout.size);
        setEnumTag(result, memory, 0);

        expect(decoderFor(nameOfType(result)).decode(hookValueAt(result, memory)).value).toEqual({ success: "https://mas.owasp.org/MASTG/" });
      });
    });

    it("decodes an enum as the name of its case, with its payload", () => {
      expect([
        decode("MASTestApp.MastgColor", "blue"),
        decode("MASTestApp.MastgTest.Direction", "east"),
        decode("MASTestApp.MastgPayload", { number: int64(5) }),
        decode("MASTestApp.MastgPayload", { ratio: 1.5 }),
        decode("MASTestApp.MastgColor?", { some: "red" }, {}, optionalMetadata("MASTestApp.MastgColor")),
      ]).toEqual(["blue", "east", { number: 5 }, { ratio: 1.5 }, "red"]);
    });

    it("decodes a class instance by its class and address, whether the hook gets it as an object or as this address", () => {
      withAppValue("box", (hookValue) => {
        const { $handle: address } = hookValue as SwiftObject;
        const decoder = decoderFor("MASTestApp.MastgBox");
        expect([hookValue, address].map((value) => decoder.decode(value).value)).toEqual([
          `MASTestApp.MastgBox@${address}`,
          `MASTestApp.MastgBox@${address}`,
        ]);
      });
    });

    it("decodes a value in another one by its own type, also one that only the bridge can read", () => {
      withAppValue("url", (value) => {
        const { $handle: address } = value as SwiftObject;
        const url = swiftMetadata("Foundation.URL");
        const urls = arrayOf(url, (element) => Memory.copy(element, address, url.typeLayout.size));
        const pair = [value, int64(1)];

        expect(decoderFor("[Foundation.URL]").decode(urls).value).toEqual(["https://mas.owasp.org/MASTG/"]);
        expect(decoderFor("(link: Foundation.URL, count: Swift.Int)").decode(pair).value).toEqual({
          link: "https://mas.owasp.org/MASTG/",
          count: 1,
        });
      });
    });

    it("decodes the values in an array of Any by the type that each one has", () => {
      const any = resolveTypeByMangledName({ address: Memory.allocUtf8String("yp"), length: 2 })!;
      const text = instanceFromJSNoJit(swiftMetadata("Swift.String"), "frooky");
      const nsString = ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String("from Objective-C"));

      withAppValue("binaryData", (data) => {
        const dataAddress = (data as SwiftObject).$handle;
        const values = arrayOf(
          any,
          anyOf(swiftMetadata("Swift.Int"), (address) => address.writeS64(-1)),
          anyOf(swiftMetadata("Swift.String"), (address) => Memory.copy(address, text.handle, 16)),
          anyOf(swiftMetadata("Foundation.Data"), (address) => Memory.copy(address, dataAddress, 16)),
          anyOf(swiftMetadata("MASTestApp.MastgPair32"), (address) => address.writeS32(-3).add(4).writeS32(7)),
          anyOf(metadataOf(Swift.type("__C.NSString")!), (address) => address.writePointer(nsString.handle)),
        );

        expect(decoderFor("[Any]").decode(values).value).toEqual([
          { type: "Swift.Int", value: -1 },
          { type: "Swift.String", value: "frooky" },
          { type: "Foundation.Data", value: "0x00ff41" },
          { type: "MASTestApp.MastgPair32", value: { a: -3, b: 7 } },
          { type: "NSString", value: "from Objective-C" },
        ]);
      });
    });

    it("decodes a C enum, an option set and a typed constant in another value as on their own", () => {
      const nsString = ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String("key"));
      const cases: [string, (address: NativePointer) => void, unknown][] = [
        ["NSDataBase64EncodingOptions", (address) => address.writeU64(5), 5],
        ["NSComparisonResult", (address) => address.writeS64(-1), -1],
        ["NSNotificationName", (address) => address.writePointer(nsString.handle), "key"],
      ];
      for (const [name, write, shown] of cases) {
        const mangled = `So${name.length}${name}V`;
        const type = resolveTypeByMangledName({ address: Memory.allocUtf8String(mangled), length: mangled.length })!;
        // As a field of a struct names its type.
        const arrayType = nameOfType(metadataFor("Swift.Array", [type])!);
        expect([name, decoderFor(arrayType).decode(arrayOf(type, write)).value]).toEqual([name, [shown]]);
      }
    });

    it("decodes an NSError in an array of errors by its class", () => {
      const error = ObjC.classes.NSError.errorWithDomain_code_userInfo_(
        ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String("frooky")),
        7,
        NULL,
      );
      const anyError = resolveTypeByMangledName({ address: Memory.allocUtf8String("s5Error_p"), length: 9 })!;
      const [shown] = decoderFor("[Swift.Error]").decode(arrayOf(anyError, (address) => address.writePointer(error.handle))).value as unknown[];
      expect(JSON.stringify(shown)).toContain("Error Domain=frooky Code=7");
    });

    it("applies types of the hook file to the class of an object behind AnyObject and Any", () => {
      const settingsByType = { NSString: { decoder: "hex" }, MastgBox: { decoder: "reference" } };
      const decodeOf = (type: string, value: unknown) =>
        new SwiftDecoderResolver({ type, settings: DEFAULT_DECODER_SETTINGS, settingsByType }).resolveDecoder().decode(value).value;
      const anyObject = resolveTypeByMangledName({ address: Memory.allocUtf8String("yXl"), length: 3 })!;
      const any = resolveTypeByMangledName({ address: Memory.allocUtf8String("yp"), length: 2 })!;
      const nsString = ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String("hi"));

      expect(
        decodeOf(
          "[Swift.AnyObject]",
          arrayOf(anyObject, (address) => address.writePointer(nsString.handle)),
        ),
      ).toEqual([{ type: "NSString", value: "0x6869" }]);
      withAppValue("box", (box) => {
        // `Any` has the class that the value was declared with, here another one than the object has.
        const declared = anyOf(swiftMetadata("Foundation.JSONEncoder"), (address) => address.writePointer((box as SwiftObject).$handle));
        expect(JSON.stringify(decodeOf("[Any]", arrayOf(any, declared)))).toContain("MASTestApp.MastgBox");
        expect(decoderFor("[Any]").decode(arrayOf(any, declared)).value).toEqual([
          { type: "MASTestApp.MastgBox", value: `MASTestApp.MastgBox@${(box as SwiftObject).$handle}` },
        ]);
      });
    });

    it("decodes a closure as the address of its code", () => {
      expect(decoderFor("(Swift.Int) -> Swift.Int").decode({ function: ptr("0x1234"), context: NULL }).value).toBe("0x1234");
    });

    it("decodes a type that is passed as a value by its name, also that of a collection", () => {
      for (const type of ["MASTestApp.MastgBox", "Swift.Array<Swift.Int>", "Swift.Dictionary<Swift.String, Swift.String>"]) {
        expect(decoderFor(`${type}.Type`).decode(type).value).toBe(type);
      }
    });

    it("decodes pointers, closures and Core Foundation objects in another value as their address", () => {
      const elementsOf = (element: Metadata): unknown => {
        const array = arrayOf(element, (address) => address.writePointer(ptr("0x1234")));
        return decoderFor(nameOfType(metadataFor("Swift.Array", [element])!)).decode(array).value;
      };
      const pointers = ["Swift.UnsafePointer<Swift.Int8>", "Swift.Optional<Swift.UnsafeMutablePointer<Swift.Int>>", "Swift.OpaquePointer"];
      // `(Int) -> Int` and a CFString.
      const others = ["S2ic", "So11CFStringRefa"].map((name) => {
        return resolveTypeByMangledName({ address: Memory.allocUtf8String(name), length: name.length })!;
      });

      expect([...pointers.map((type) => resolveSwiftType(type)!), ...others].map(elementsOf)).toEqual(Array(5).fill(["0x1234"]));
      expect(elementsOf(swiftMetadata("Swift.ObjectIdentifier"))).toEqual([{ _value: "0x1234" }]);
    });

    it("says that it doesn't know the address of a pointer that the bridge has read", () => {
      expect(decoderFor("Swift.UnsafePointer<Swift.Int8>").decode({ _rawValue: null }).value).toBe("unknown address");
    });

    describe("with a slice", () => {
      const bytes = Memory.alloc(16).writeByteArray([0x66, 0x72, 0x6f, 0x6f, 0x6b, 0x79, 0x00, 0xff]);
      const slice = { length: "count" };

      it("decodes the bytes of a raw pointer or a pointer to bytes as text or hex, as in C", () => {
        for (const type of ["UnsafeRawPointer", "UnsafeMutableRawPointer", "UnsafePointer<Swift.UInt8>", "UnsafeMutablePointer<Swift.Int8>"]) {
          const decoder = decoderFor(`Swift.${type}`, { slice });
          expect([{ length: 6 }, { length: 8 }, { length: 2, offset: 3 }, { length: 0 }].map((part) => decoder.decode(bytes, part).value)).toEqual([
            "frooky",
            "0x66726f6f6b7900ff",
            "ok",
            "",
          ]);
        }
        expect(decoderFor("Swift.UnsafeRawPointer", { slice, decoder: "hex" }).decode(bytes, { length: 2 }).value).toBe("0x6672");
        expect(decoderFor("Swift.UnsafeRawPointer", { slice, maxLength: 3 }).decode(bytes, { length: 6 }).value).toBe("fro...");
      });

      it("decodes the elements of a pointer to other values as a list", () => {
        const numbers = Memory.alloc(16);
        [-1, 7, 9].forEach((number, i) => numbers.add(i * 4).writeS32(number));
        expect(decoderFor("Swift.UnsafePointer<Swift.Int32>", { slice }).decode(numbers, { length: 2, offset: 1 }).value).toEqual([7, 9]);
        expect(decoderFor("Swift.UnsafePointer<Swift.Int32>", { slice, decoder: "hex" }).decode(numbers, { length: 2, offset: 1 }).value).toBe(
          "0x0700000009000000",
        );
        expect(decoderFor("Swift.UnsafePointer<Swift.Int32>", { slice, maxItems: 2 }).decode(numbers, { length: 3 }).value).toEqual([
          ...[-1, 7],
          "[truncated at 2]",
        ]);
        const doubles = Memory.alloc(16);
        [1.5, -2].forEach((number, i) => doubles.add(i * 8).writeDouble(number));
        const optional = "Swift.Optional<Swift.UnsafeMutablePointer<Swift.Double>>";
        expect(decoderFor(optional, { slice }).decode(doubles, { length: 2 }).value).toEqual([1.5, -2]);
        expect(decoderFor(optional, { slice }).decode(NULL, { length: 2 }).value).toBeNull();
        const texts = instanceFromJSNoJit(tupleMetadata("Swift.String", "Swift.String"), ["a", "frooky"]);
        expect(decoderFor("Swift.UnsafePointer<Swift.String>", { slice }).decode(texts.handle, { length: 2 }).value).toEqual(["a", "frooky"]);
        texts.dispose();
      });

      it("is needed to decode more than the address", () => {
        const warn = spyOn(logger, "warn");
        try {
          for (const type of ["Swift.UnsafeRawPointer", "Swift.UnsafePointer<Swift.UInt8>"])
            for (const decoder of ["string", "hex", "sha256", "elements"])
              expect([type, decoder, decoderFor(type, { decoder }).decode(bytes).value]).toEqual([type, decoder, bytes.toString()]);
          expect(warn).toHaveBeenCalledTimes(8);
          expect(String(warn.mock.calls[0][0])).toContain("it needs a 'slice' with a 'length'");
        } finally {
          warn.mockRestore();
        }
      });

      it("only works on a pointer whose elements have a size", () => {
        expect(decoderFor("Swift.UnsafeRawPointer").isSliceable).toBe(true);
        expect(() => decoderFor("Swift.UnsafeRawPointer", { slice: { offset: 1 } })).toThrow("needs a 'length'");
        for (const type of ["Swift.Int", "Swift.String", "Foundation.Data", "Swift.Array<Swift.UInt8>", "Swift.OpaquePointer"])
          expect([type, decoderFor(type).isSliceable]).toEqual([type, false]);
      });

      it("takes only an integer as its length", () => {
        for (const type of ["Swift.Int", "Swift.UInt8", "Swift.Optional<Swift.Int>"])
          expect([type, decoderFor(type).countIn]).toEqual([type, "value"]);
        for (const type of ["Swift.Double", "Swift.String", "Swift.UnsafeRawPointer", "Swift.UnsafePointer<Swift.Int>"])
          expect([type, decoderFor(type).countIn]).toEqual([type, undefined]);
      });
    });

    it("decodes a pointer that is nil as null, and a buffer by its address and its length", () => {
      const buffer = "Swift.UnsafeBufferPointer<Swift.UInt8>";
      const buffers = arrayOf(
        resolveSwiftType(buffer)!,
        (address) => address.writePointer(NULL).add(8).writeS64(0),
        (address) => address.writePointer(ptr("0x1234")).add(8).writeS64(6),
      );

      expect(decoderFor(`[${buffer}]`).decode(buffers).value).toEqual([
        { _position: null, count: 0 },
        { _position: "0x1234", count: 6 },
      ]);
    });

    it("decodes the state of an MD5 of CryptoKit, which is behind two C pointers", () => {
      const type = "CryptoKit.Insecure.MD5";
      const init = Module.getGlobalExportByName("$s9CryptoKit8InsecureO3MD5VAEycfC");
      // It returns the MD5 in memory at x8, as C does a struct of 4 words.
      const [state] = new NativeFunction(init, ["pointer", "pointer", "pointer", "pointer"] as any, [])() as unknown as NativePointer[];
      const md5 = ValueInstance.adopt(swiftMetadata(type), Memory.alloc(Process.pointerSize).writePointer(state));

      const settingsByType = { "CryptoKit.CoreCryptoDigestBuffer<CryptoKit.Insecure.MD5>": { decoder: "fields" } } as const;
      const decoder = new SwiftDecoderResolver({ type, settings: DEFAULT_DECODER_SETTINGS, settingsByType }).resolveDecoder();

      expect(JSON.stringify(decoder.decode(asSwiftObject(md5)).value)).toMatch(
        /^\{"impl":\{"digestBuffer":\{"ccDigestInfo":"0x[0-9a-f]{6,}","ccDigestCtx":"0x[0-9a-f]{6,}"\}\}\}$/,
      );
    });

    describe("a digest of CryptoKit", () => {
      const DIGESTS = ["Insecure.MD5", "Insecure.SHA1", "SHA256", "SHA384", "SHA512", "SHA3_256", "SHA3_384", "SHA3_512"].map(
        (name) => `CryptoKit.${name}Digest`,
      );
      const hexOf = (length: number) => `0x${Array.from({ length }, (_, i) => (0xf0 ^ i).toString(16).padStart(2, "0")).join("")}`;
      const digestOf = (type: string): { metadata: Metadata; address: NativePointer } => {
        const metadata = swiftMetadata(type);
        const { size } = metadata.typeLayout;
        return { metadata, address: Memory.alloc(size).writeByteArray(Array.from({ length: size }, (_, i) => 0xf0 ^ i)) };
      };

      it("is decoded as hex, as many bytes as CryptoKit says", () => {
        // SHA-3 is only in iOS 26 and later.
        const known = DIGESTS.filter((type) => Swift.type(type) !== null);
        const lengthOf = (type: string) => {
          const [, outer, name] = /^CryptoKit\.(Insecure)?\.?(\w+)$/.exec(type)!;
          const symbol = `$s9CryptoKit${outer ? "8InsecureO" : ""}${name.length}${name}V9byteCountSivgZ`;
          return Number(new NativeFunction(Module.getGlobalExportByName(symbol), "int64", [])());
        };

        const decoded = known.map((type) => {
          const { metadata, address } = digestOf(type);
          return [type, decoderFor(type).decode(hookValueAt(metadata, address)).value];
        });

        expect(known.length).toBeGreaterThanOrEqual(5);
        expect(decoded).toEqual(known.map((type) => [type, hexOf(lengthOf(type))]));
      });

      it("is decoded in the same way from an object of the bridge and from a hook's own reader, up to maxLength bytes", () => {
        const { metadata, address } = digestOf("CryptoKit.Insecure.SHA1Digest");
        const values = [asSwiftObject(ValueInstance.borrow(metadata, address)), plainReaderOf(metadata)!(address)];

        expect(values.map((value) => decoderFor("CryptoKit.Insecure.SHA1Digest").decode(value).value)).toEqual([hexOf(20), hexOf(20)]);
        expect(values.map((value) => decoderFor("CryptoKit.Insecure.SHA1Digest", { maxLength: 3 }).decode(value).value)).toEqual([
          `${hexOf(3)}...`,
          `${hexOf(3)}...`,
        ]);
      });

      it("takes the other decoders for bytes", () => {
        const { metadata, address } = digestOf("CryptoKit.Insecure.MD5Digest");

        expect(
          decoderFor("CryptoKit.Insecure.MD5Digest", { decoder: "bytes", byteFormat: "string" }).decode(hookValueAt(metadata, address)).value,
        ).toBe("................");
      });
    });
  });

  describe("imported C types and Objective-C typed constants, read from memory as their hooks read them", () => {
    it("decodes signed and unsigned imported C integers, those beyond 2^53 as decimal strings", () => {
      expect([
        decodeImported("__C.CLAuthorizationStatus", Memory.alloc(4).writeS32(-25300)),
        decodeImported("__C.NSDataWritingOptions", Memory.alloc(8).writeU64(uint64("18446744073709551615"))),
        decodeImported("__C.CFComparisonResult", Memory.alloc(8).writeS64(int64("-1"))),
      ]).toEqual([-25300, "18446744073709551615", -1]);
    });

    it("decodes float and double typed C constants", () => {
      expect([
        decodeImported("__C.UILayoutPriority", Memory.alloc(4).writeFloat(750.5)),
        decodeImported("__C.UIFontWeight", Memory.alloc(8).writeDouble(0.25)),
      ]).toEqual([750.5, 0.25]);
    });

    it("decodes an Objective-C typed string constant by its NSString value, and null for nil", () => {
      const nsString = ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String("NSURLNameKey"));

      expect([
        decodeImported("__C.NSURLResourceKey", Memory.alloc(Process.pointerSize).writePointer(nsString.handle)),
        decodeImported("Swift.Optional<__C.NSURLResourceKey>", Memory.alloc(Process.pointerSize).writePointer(NULL)),
      ]).toEqual(["NSURLNameKey", null]);
    });
  });
});
