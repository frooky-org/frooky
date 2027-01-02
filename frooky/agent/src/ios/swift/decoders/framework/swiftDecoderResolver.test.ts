import ObjC from "frida-objc-bridge";
import type { SwiftValue } from "frida-swift-bridge";
import Swift from "frida-swift-bridge";
import type { Metadata } from "frida-swift-bridge/abi";
import { asSwiftObject, ClassInstance, metadataFor, metadataOf, MetadataKind, ValueInstance } from "frida-swift-bridge/abi";
import type { DecodeSettings } from "../../../../shared/decoders/framework/decoderTypes";
import type { DecodedValue } from "../../../../shared/decoders/framework/decodedValue";
import { withObjectClass } from "../../../../shared/decoders/framework/decodedValue";
import { DEFAULT_BASE_DECODER_SETTINGS } from "../../../../shared/defaultValues";
import type { DecoderChoice } from "../../../../shared/frookySettings";
import type { InputParamSettings } from "../../../../shared/input/inputSettings";
import { normalizeValueSettings } from "../../../../shared/input/inputSettings";
import type { InputTypes } from "../../../../shared/input/inputTypes";
import { readTypes } from "../../../../shared/input/inputTypes";
import { logger } from "../../../../shared/logger";
import { decodeImportedCMemory, importedCKindOf } from "../../../native/decoders/helpers/importedCTypes";
import { ObjcDecoderResolver } from "../../../objc/decoders/framework/objcDecoderResolver";
import { objcObjects, typeOfObject } from "../../../objc/decoders/helpers/objcObjects";
import { findTypeMethods } from "../../swiftMethodSymbols";
import { instanceFromJSNoJit } from "../../swiftBridgeWorkarounds";
import { SwiftDecoder } from "../swiftDecoder";
import { SwiftDecoderResolver, swiftFieldsOf } from "./swiftDecoderResolver";
import { valueAt } from "../helpers/swiftMemoryReaders";
import { baseTypeOf } from "../helpers/swiftValueTypes";

type TestSettings = InputParamSettings<DecoderChoice> & { name?: string; types?: InputTypes };

function decoderFor(type: string, { name, types, ...settings }: TestSettings = {}) {
  const settingsByType = types && readTypes(types).settings;
  return new SwiftDecoderResolver({
    type,
    name,
    settingsByType,
    settings: normalizeValueSettings(settings, DEFAULT_BASE_DECODER_SETTINGS),
  }).resolveDecoder();
}

function swiftMetadata(typeName: string): Metadata {
  const type = Swift.type(typeName);
  if (type === null) throw new Error(`no Swift type ${typeName}`);
  return metadataOf(type);
}

const optionalMetadata = (wrapped: string): Metadata => metadataFor("Swift.Optional", [swiftMetadata(wrapped)])!;

// Decodes a value that JavaScript writes. `metadata` is its type where `type` isn't the full name of one, e.g. for `Int?`.
function decode(type: string, value: SwiftValue, settings?: TestSettings, metadata: string | Metadata = type): unknown {
  const valueType = typeof metadata === "string" ? swiftMetadata(metadata) : metadata;
  const instance = instanceFromJSNoJit(valueType, value);
  try {
    return decoderFor(type, settings).decode(valueAt(valueType, instance.handle)).value;
  } finally {
    instance.dispose();
  }
}

// As a hook reads a value of an imported C type.
const decodeImported = (type: string, address: NativePointer, settings?: TestSettings): unknown =>
  decoderFor(type, settings).decode(decodeImportedCMemory(importedCKindOf(baseTypeOf(type))!, address)).value;

// Functions of MastgTest in the target app, for values that JavaScript can't write.
const APP_VALUES = {
  textData: "Foundation.Data",
  binaryData: "Foundation.Data",
  base64Data: "Foundation.Data",
  url: "Foundation.URL",
  dictionary: "Swift.Dictionary<Swift.String, Swift.Int>",
  box: "MASTestApp.MastgBox",
};

function decodeAppValue(name: keyof typeof APP_VALUES, settings?: TestSettings, type: string = APP_VALUES[name]): DecodedValue {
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
  if (metadata.kind === MetadataKind.Class) return decoderFor(type, settings).decode(asSwiftObject(new ClassInstance(storage.readPointer())));
  const instance = ValueInstance.adopt(metadata, storage);
  try {
    return decoderFor(type, settings).decode(asSwiftObject(instance));
  } finally {
    instance.dispose();
  }
}

const nsString = (text: string): ObjC.Object => ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String(text));

const cgFloatType = () => ["CoreGraphics.CGFloat", "CoreFoundation.CGFloat", "Foundation.CGFloat"].find((name) => Swift.type(name) !== null)!;

const URL_TEXT = "https://mas.owasp.org/MASTG/";
const OUTPUT_FORMATTING = "Foundation.JSONEncoder.OutputFormatting";

describe("SwiftDecoderResolver", () => {
  let warnSpy: Mock;
  beforeEach(() => {
    warnSpy = spyOn(logger, "warn");
  });
  afterEach(() => {
    warnSpy.mockRestore();
  });
  const warnings = () => warnSpy.mock.calls.map(([message]) => String(message));

  it("names a type declared without its module by its full name, and takes the sugar of Swift", () => {
    expect(decoderFor("Int16").declaredType).toBe("Swift.Int16");
    expect([
      decode("String", "abc", {}, "Swift.String"),
      decode("Character?", { some: { _str: "A" } }, {}, optionalMetadata("Swift.Character")),
      decode("Int?", { some: int64(-1) }, {}, optionalMetadata("Swift.Int")),
      decode("[String]", ["a", "b", "c"], { maxItems: 2 }, "Swift.Array<Swift.String>"),
    ]).toEqual(["abc", "A", -1, ["a", "b", "[truncated at 2]"]]);
  });

  it("decodes a collection of a generic parameter by the types that it has itself", () => {
    expect(decode("[A]", [1, 2], {}, "Swift.Array<Swift.Int>")).toEqual([1, 2]);
    expect(decode("[A]?", ["a", "b"], {}, "Swift.Array<Swift.String>")).toEqual(["a", "b"]);
    expect(decodeAppValue("dictionary", {}, "[A : B]").value).toEqual(decodeAppValue("dictionary").value);
  });

  it("decodes a generic struct of the standard library, and an Optional of it", () => {
    const range = { lowerBound: 1, upperBound: 32 };
    const optionalRange = optionalMetadata("Swift.Range<Swift.Int>");

    expect([
      decode("Swift.Range<Swift.Int>", range),
      decode("Swift.Optional<Swift.Range<Swift.Int>>", { some: range }, {}, optionalRange),
      decode("Swift.Optional<Swift.Range<Swift.Int>>", null, {}, optionalRange),
    ]).toEqual([{ lowerBound: 1, upperBound: 32 }, { lowerBound: 1, upperBound: 32 }, null]);
  });

  describe("an Objective-C object", () => {
    it("is decoded as in an Objective-C hook, with its class if it isn't the declared one", () => {
      expect(decoderFor("__C.NSString").decode(nsString("1.5").handle).value).toBe("1.5");
      expect(decoderFor("__C.NSObject").decode(nsString("1.5").handle).value).toEqual({ type: "NSString", value: "1.5" });
      expect(decoderFor("Swift.Optional<__C.NSString>").decode(null).value).toBeNull();
    });

    it("has its class as objectClass in the event, unless the value is its class and address", () => {
      const object = ObjC.classes.NSObject.alloc().init();
      const shownAs = (type: string, value: NativePointer, decoder?: DecoderChoice) =>
        JSON.parse(JSON.stringify(withObjectClass(decoderFor(type, { decoder }).decode(value))));
      const type = "__C.NSObject";

      expect(shownAs(type, nsString("1.5").handle)).toEqual({ type, objectClass: "NSString", value: "1.5" });
      expect(shownAs("__C.NSString", nsString("1.5").handle)).toEqual({ type: "__C.NSString", value: "1.5" });
      expect(shownAs(type, nsString("1.5").handle, "string")).toEqual({ type, value: "1.5" });
      expect(shownAs("__C.NSURL", object.handle)).toEqual({ type: "__C.NSURL", value: `NSObject@${String(object.handle)}` });
      expect(shownAs(type, NULL)).toEqual({ type, value: null });
      object.release();
    });

    it("is decoded with the decoder of the value or of its class in the hook file", () => {
      const types: InputTypes = { NSString: { decoder: "hex" } };
      const dictionary = ObjC.classes.NSMutableDictionary.dictionary();
      dictionary.setObject_forKey_(nsString("hi"), nsString("user"));

      expect(decoderFor("__C.NSString", { decoder: "hex" }).decode(nsString("hi").handle).value).toBe("0x6869");
      expect(decoderFor("__C.NSString", { types }).decode(nsString("hi").handle).value).toBe("0x6869");
      expect(decoderFor("__C.NSDictionary", { types }).decode(dictionary.handle).value).toEqual({
        user: { type: "NSString", value: "0x6869" },
      });
      expect(decoderFor("Swift.Optional<__C.NSDictionary>", { decoder: "reference" }).decode(dictionary.handle)).toEqual({
        type: "Swift.Optional<__C.NSDictionary>",
        value: `NSDictionary@${String(dictionary.handle)}`,
      });
    });

    it("keeps what frooky knows about its class", () => {
      const number = ObjC.classes.NSDecimalNumber.decimalNumberWithString_(nsString("3.141592653589793238462643383"));
      expect(decoderFor("__C.NSDecimalNumber").decode(number.handle).value).toBe("3.141592653589793238462643383");
    });
  });

  describe("types of the hook file", () => {
    it("decide how every value of a type is shown, by its name with or without the module", () => {
      const asHex = [{ Data: { decoder: "hex" } }, { "Foundation.Data": { decoder: "hex" } }] as InputTypes[];

      expect(asHex.map((types) => decodeAppValue("textData", { types }).value)).toEqual(["0x66726f6f6b79", "0x66726f6f6b79"]);
      expect(decodeAppValue("textData", { types: asHex[0] }, "A").value).toEqual({ type: "Foundation.Data", value: "0x66726f6f6b79" });
      expect(decode("Swift.Int?", { some: int64(-1) }, { types: { Int: { decoder: "hex" } } }, optionalMetadata("Swift.Int"))).toBe(
        "0xffffffffffffffff",
      );
      expect(warnings()).toEqual([]);
    });

    it("also apply inside other values, but not to the keys of a dictionary, which are names", () => {
      const types: InputTypes = { String: { decoder: "hex" }, Int: { decoder: "hex" } };

      expect(decode("[String]", ["a", "b"], { types }, "Swift.Array<Swift.String>")).toEqual(["0x61", "0x62"]);
      expect(decode("MASTestApp.MastgLabeled", { mixed: { ratio: 0.5, count: int64(8) }, name: "hi" }, { types })).toEqual({
        mixed: { ratio: 0.5, count: "0x8" },
        name: "0x6869",
      });
      expect(decodeAppValue("dictionary", { types }).value).toEqual({ port: "0x1f90" });
    });

    it("can name a generic type, with or without its arguments", () => {
      const sizes = ["Array", "Array<Int>", "[Int]"].map((name) =>
        decode("[Int]", [int64(1), int64(2)], { types: { [name]: { maxItems: 1 } } }, "Swift.Array<Swift.Int>"),
      );
      expect(sizes).toEqual(Array(3).fill([1, "[truncated at 1]"]));
      expect(decode("[Int]", [int64(1)], { types: { "Array<String>": { maxItems: 0 } } }, "Swift.Array<Swift.Int>")).toEqual([1]);
    });

    it("name the closest type, in any order", () => {
      const entries: [string, InputTypes[string]][] = [
        ["Array", { maxItems: 1 }],
        ["[Int]", { decoder: { constant: { ONE: 1 } } }],
      ];
      for (const types of [entries, [...entries].reverse()]) {
        expect(decode("[Int]", [int64(1), int64(2)], { types: Object.fromEntries(types) }, "Swift.Array<Swift.Int>")).toEqual(["ONE", 2]);
      }
    });

    it("lose against the decoder of the value, and win over what frooky knows", () => {
      const date = { _time: 1.5 };

      expect(decode("Swift.String", "hi", { decoder: "string", types: { String: { decoder: "hex" } } })).toBe("hi");
      expect(decode("Foundation.Date", date)).toBe("2001-01-01T00:00:01.500Z");
      expect(decode("Foundation.Date", date, { types: { Date: { decoder: "fields" } } })).toEqual({ _time: 1.5 });
    });

    it("apply to the instances of a class, whatever type is declared for them", () => {
      const types: InputTypes = { MastgBox: { decoder: { fields: ["value"] } } };

      expect(decodeAppValue("box", { types }).value).toEqual({ value: 7 });
      for (const declared of ["MASTestApp.MastgNamed", "A"]) {
        expect(decodeAppValue("box", { types }, declared).value).toEqual({ type: "MASTestApp.MastgBox", value: { value: 7 } });
      }
    });

    it("apply to the instances of a subclass too", () => {
      const store = ObjC.classes["MASTestApp.MastgNumberStore"].alloc().handle;
      const types: InputTypes = { MastgBaseStore: { objectId: true } };

      expect(decoderFor("MASTestApp.MastgNumberStore", { types }).decode(store).objectId).toBe(String(store));
    });
  });

  describe("a decoder that doesn't fit", () => {
    it("is left out with a warning, and the next one shows the value", () => {
      expect(decode("Foundation.Date", { _time: 1.5 }, { name: "start", decoder: "hex" })).toBe("2001-01-01T00:00:01.500Z");
      expect(decode("MASTestApp.MastgPair32", { a: -3, b: 7 }, { decoder: "string" })).toEqual({ a: -3, b: 7 });
      expect(decode("Swift.String", "abc", { decoder: "reference" })).toBe("abc");
      expect(decode("Swift.String", "a", { decoder: "fd" })).toBe("a");
      expect(warnings()).toEqual([
        "Decoder 'hex' doesn't fit Foundation.Date 'start'",
        "Decoder 'string' doesn't fit MASTestApp.MastgPair32",
        "Decoder 'reference' doesn't fit Swift.String",
        "Decoder 'fd' doesn't fit Swift.String: hooks of this language don't have it",
      ]);
    });

    it("is left out with a warning for an enum without payloads, which has nothing in it", () => {
      const decoders: DecoderChoice[] = ["base64", "hex", "sha256", { constant: { ONE: 1 } }, { bitmask: { ONE: 1 } }, "elements", "fields"];

      expect(decoders.map((decoder) => decode("MASTestApp.MastgColor", "green", { decoder }))).toEqual(decoders.map(() => "green"));
      const names = ["base64", "hex", "sha256", "constant", "bitmask", "elements", "fields"];
      expect(warnings().map((warning) => warning.split(":")[0])).toEqual(names.map((name) => `Decoder '${name}' doesn't fit MASTestApp.MastgColor`));
      expect(decode("MASTestApp.MastgColor", "green", { decoder: "string" })).toBe("green");
      expect(warnings()).toHaveLength(names.length);
    });

    it("is used for the elements if it fits these", () => {
      expect(decode("[Int32]", [1, -1], { decoder: "hex" }, "Swift.Array<Swift.Int32>")).toEqual(["0x1", "0xffffffff"]);
      expect(decode("MASTestApp.MastgPayload", { number: int64(10) }, { decoder: "hex" })).toEqual({ number: "0xa" });
      expect(decodeAppValue("dictionary", { decoder: { constant: { HTTP_ALT: 8080 } } }).value).toEqual({ port: "HTTP_ALT" });
      expect(warnings()).toEqual([]);
    });

    it("names the type of the value if the declared one doesn't say it", () => {
      expect(decodeAppValue("url", { name: "link", decoder: "hex" }, "A").value).toEqual({ type: "Foundation.URL", value: URL_TEXT });
      expect(warnings()).toEqual(["Decoder 'hex' doesn't fit Foundation.URL in A 'link'"]);
    });
  });

  describe("decoder: string", () => {
    it("decodes Data and a number as text, up to maxLength bytes, and nil as null", () => {
      expect([
        decode("A", { _str: "ü" }, { decoder: "string" }, "Swift.Character"),
        decode("Swift.Int", int64(42), { decoder: "string" }),
        decode("Swift.String?", null, { decoder: "string" }, optionalMetadata("Swift.String")),
        decodeAppValue("textData", { decoder: "string", maxLength: 3 }).value,
        decodeAppValue("binaryData", { decoder: "string" }, "A").value,
      ]).toEqual(["ü", "42", null, "fro...", "..A"]);
    });
  });

  describe("decoder: hex", () => {
    it("decodes a String, a Character and Data as the hex of their bytes, up to maxLength bytes, also on generic parameters", () => {
      expect([
        decode("Swift.String", "frooky", { decoder: "hex", maxLength: 3 }),
        decode("Swift.Character", { _str: "é" }, { decoder: "hex" }),
        decode("Swift.String?", { some: "A" }, { decoder: "hex" }, optionalMetadata("Swift.String")),
        decode("A", "frooky", { decoder: "hex", maxLength: 3 }, "Swift.String"),
        decode("A", { _str: "é" }, { decoder: "hex" }, "Swift.Character"),
        decodeAppValue("textData", { decoder: "hex", maxLength: 3 }).value,
        decodeAppValue("binaryData", { decoder: "hex" }, "A").value,
      ]).toEqual(["0x66726f...", "0xc3a9", "0x41", "0x66726f...", "0xc3a9", "0x66726f...", "0x00ff41"]);
    });

    it("decodes an integer as the bits of its size", () => {
      expect([
        decode("Swift.Int8", -1, { decoder: "hex" }),
        decode("Swift.Int16", -2, { decoder: "hex" }),
        decode("Swift.Int32?", { some: -1 }, { decoder: "hex" }, optionalMetadata("Swift.Int32")),
        decode("Swift.Int", int64(255), { decoder: "hex" }),
        decode("Swift.Int", int64(-1), { decoder: "hex" }),
        decode("Swift.UInt64", uint64("18446744073709551615"), { decoder: "hex" }),
        decode("A", int64(255), { decoder: "hex" }, "Swift.Int"),
        decodeImported("__C.NSDataWritingOptions", Memory.alloc(8).writeU64(5), { decoder: "hex" }),
      ]).toEqual(["0xff", "0xfffe", "0xffffffff", "0xff", "0xffffffffffffffff", "0xffffffffffffffff", "0xff", "0x5"]);
    });

    it("decodes a Float, a Double and a CGFloat as their IEEE 754 bits, and nil as null", () => {
      expect([
        decode("Swift.Float", 1.5, { decoder: "hex" }),
        decode("Swift.Double", 1.5, { decoder: "hex" }),
        decode("A", 1.5, { decoder: "hex" }, "Swift.Double"),
        decode(cgFloatType(), { native: 1.5 }, { decoder: "hex" }),
        decode("Swift.Double?", null, { decoder: "hex" }, optionalMetadata("Swift.Double")),
      ]).toEqual(["0x3fc00000", "0x3ff8000000000000", "0x3ff8000000000000", "0x3ff8000000000000", null]);
    });
  });

  describe("decoder: base64 and sha256", () => {
    it("decodes base64 text in a String or Data, bytes that aren't text as hex, up to maxLength bytes, and nil as null", () => {
      expect([
        decode("Swift.String", "ZnJvb2t5", { decoder: "base64" }),
        decode("Swift.String?", { some: "ZnJvb2t5" }, { decoder: "base64" }, optionalMetadata("Swift.String")),
        decode("A", "ZnJvb2t5", { decoder: "base64" }, "Swift.String"),
        decode("Swift.String", "AP8=", { decoder: "base64" }),
        decode("Swift.String", "ZnJvb2t5", { decoder: "base64", maxLength: 3 }),
        decode("Swift.String?", null, { decoder: "base64" }, optionalMetadata("Swift.String")),
        decodeAppValue("base64Data", { decoder: "base64" }).value,
      ]).toEqual(["frooky", "frooky", "frooky", "0x00ff", "fro...", null, "frooky"]);
    });

    it("base64 doesn't fit a number", () => {
      expect(decode("Swift.Int", int64(255), { decoder: "base64" })).toBe(255);
    });

    it("shows the hash of all bytes of a String or Data", () => {
      const hash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
      expect(decode("Swift.String", "abc", { decoder: "sha256", maxLength: 1 })).toBe(hash);
    });
  });

  it("adds the address of an instance as its objectId", () => {
    const types: InputTypes = { MastgBox: { objectId: true, decoder: "fields" } };
    for (const settings of [{ objectId: true, decoder: "fields" }, { types }] as const) {
      const { objectId, value } = decodeAppValue("box", settings);
      expect([value, typeof objectId]).toEqual([{ value: 7 }, "string"]);
    }
    expect(decode("Swift.String", "abc", { objectId: true })).toBe("abc");
  });

  describe("decoder: call", () => {
    it("calls the methods of the Objective-C class that a type converts to", () => {
      expect(decodeAppValue("url", { decoder: { call: ["host", ["path", "where"], "port"] } }).value).toEqual({
        ...{ host: "mas.owasp.org", where: "/MASTG", port: null },
      });
      expect(decodeAppValue("url", { decoder: { call: "nope" } }).value).toBe("https://mas.owasp.org/MASTG/");
      expect(warnings()[0]).toContain("it has no method 'nope' without arguments");
    });
  });

  it("shows an instance of a class without a text by its class and its address", () => {
    const store = ObjC.classes["MASTestApp.MastgNumberStore"].alloc().handle;
    expect(decoderFor("MASTestApp.MastgNumberStore").decode(store).value).toBe(`MASTestApp.MastgNumberStore@${store}`);
  });

  describe("decoder: fields", () => {
    it("shows the chosen fields of a struct or a class instance, with other names and settings if they have them", () => {
      const labeled = { mixed: { ratio: 0.5, count: int64(8) }, name: "hi" };

      expect(decode("MASTestApp.MastgLabeled", labeled, { decoder: { fields: [["name", "title", { decoder: "hex" }]] } })).toEqual({
        title: "0x6869",
      });
      expect(decodeAppValue("box", { decoder: "fields" }).value).toEqual({ value: 7 });
      expect(decode("MASTestApp.MastgLabeled", labeled, { decoder: { fields: ["size"] } })).toEqual({
        mixed: { ratio: 0.5, count: 8 },
        name: "hi",
      });
      expect(warnings()).toEqual(["Decoder 'fields' doesn't fit MASTestApp.MastgLabeled: Error: it has no field 'size', only mixed, name"]);
    });
  });

  describe("a decoder for a type", () => {
    class TestDecoder extends SwiftDecoder {
      static override readonly decoderName = "test";
      static decodeWith: (decoder: any, value: unknown, settings: DecodeSettings) => unknown;
      decode(value: unknown, settings: DecodeSettings): unknown {
        return TestDecoder.decodeWith(this, value, settings);
      }
    }
    const code = (decodeWith: typeof TestDecoder.decodeWith) => {
      TestDecoder.decodeWith = decodeWith;
      return { decoder: TestDecoder };
    };

    it("reads the fields of a struct, of the one in it and of a class instance", () => {
      const labeled = { mixed: { ratio: 0.5, count: int64(8) }, name: "hi" };
      const read = code((decoder, value, settings) => {
        const { name, mixed } = decoder.toFields(value);
        return { title: decoder.toText(name, settings)[0].toUpperCase(), half: decoder.toFields(mixed).ratio / 2, mixed };
      });

      expect(decode("MASTestApp.MastgLabeled", labeled, read)).toEqual({ title: "HI", half: 0.25, mixed: { ratio: 0.5, count: 8 } });
      expect(
        decodeAppValue(
          "box",
          code((decoder, box) => decoder.toFields(box).value + 1),
        ).value,
      ).toBe(8);
      expect(warnings()).toEqual([]);
    });

    it("reads the elements of an array up to maxItems", () => {
      const read = code((decoder, value, settings) => {
        const elements: string[] = [];
        const hasMore = decoder.toList(value, settings, (element: unknown) => elements.push(`${decoder.toText(element, settings)[0]}!`));
        return [...elements, hasMore];
      });
      expect(decode("[String]", ["a", "b", "c"], { ...read, maxItems: 2 }, "Swift.Array<Swift.String>")).toEqual(["a!", "b!", true]);
    });
  });

  describe("decoder: constant and bitmask", () => {
    const constants = { ENCRYPT: 1, DECRYPT: 2, MINUS_ONE: -1 };
    const flags = { ATOMIC: 1, WITHOUT_OVERWRITING: 2, COMPLETE_PROTECTION: 4 };

    it("names a constant of an integer or imported C enum, also one with the other sign, and keeps a value without a name", () => {
      const settings = { decoder: { constant: constants } };

      expect([
        decode("Swift.Int32", 2, settings),
        decode("Swift.Int8", -1, settings),
        decode("Swift.UInt32", 4294967295, settings),
        decode("Swift.Int", int64(2), settings),
        decode("A", int64(2), settings, "Swift.Int"),
        decodeImported("__C.CLAuthorizationStatus", Memory.alloc(4).writeS32(1), settings),
        decode("Swift.Int32", 3, settings),
        decode("Swift.Int", int64(9), settings),
        decode("Swift.Int?", null, settings, optionalMetadata("Swift.Int")),
      ]).toEqual(["DECRYPT", "MINUS_ONE", "MINUS_ONE", "DECRYPT", "DECRYPT", "ENCRYPT", 3, 9, null]);
    });

    it("names the set bits of an integer, and the bits without a name in hex", () => {
      const settings = { decoder: { bitmask: flags } };

      expect([
        decode("Swift.UInt32", 6, settings),
        decode("Swift.UInt", uint64(17), settings),
        decode("A", uint64(5), settings, "Swift.UInt"),
        decodeImported("__C.NSDataWritingOptions", Memory.alloc(8).writeU64(5), settings),
        decode("Swift.UInt?", null, settings, optionalMetadata("Swift.UInt")),
      ]).toEqual([
        ["WITHOUT_OVERWRITING", "COMPLETE_PROTECTION"],
        ["ATOMIC", "0x10"],
        ["ATOMIC", "COMPLETE_PROTECTION"],
        ["ATOMIC", "COMPLETE_PROTECTION"],
        null,
      ]);
    });

    it("names the rawValue of an OptionSet written in Swift", () => {
      const constants = { prettyPrinted: 1, sortedKeys: 2 };
      const bitmask = { decoder: { bitmask: constants } };
      const constant = { decoder: { constant: constants } };
      const optional = optionalMetadata(OUTPUT_FORMATTING);

      expect([
        decode(OUTPUT_FORMATTING, { rawValue: uint64(3) }),
        decode(OUTPUT_FORMATTING, { rawValue: uint64(3) }, bitmask),
        decode(OUTPUT_FORMATTING, { rawValue: uint64(10) }, bitmask),
        decode(OUTPUT_FORMATTING, { rawValue: uint64(0) }, bitmask),
        decode(OUTPUT_FORMATTING, { rawValue: uint64(2) }, constant),
        decode(OUTPUT_FORMATTING, { rawValue: uint64(3) }, constant),
        decode(`${OUTPUT_FORMATTING}?`, { some: { rawValue: uint64(2) } }, bitmask, optional),
        decode(`${OUTPUT_FORMATTING}?`, null, bitmask, optional),
        decode(OUTPUT_FORMATTING, { rawValue: uint64(3) }, { types: { "JSONEncoder.OutputFormatting": bitmask } }),
      ]).toEqual([
        { rawValue: 3 },
        ["prettyPrinted", "sortedKeys"],
        ["sortedKeys", "0x8"],
        [],
        "sortedKeys",
        3,
        ["sortedKeys"],
        null,
        ["prettyPrinted", "sortedKeys"],
      ]);
    });

    it("don't fit without constants", () => {
      expect(decode("Swift.Int", int64(1), { decoder: "constant" })).toBe(1);
      expect(warnings()[0]).toContain("Decoder 'constant' doesn't fit Swift.Int: Error: it needs its constants");
    });
  });
});

// As an Objective-C hook shows an object that it gets as `id`.
function decodeInObjc(object: NativePointer, { types, ...settings }: TestSettings = {}): unknown {
  const { definitions, settings: settingsByType } = readTypes(types);
  return new ObjcDecoderResolver({
    ...{ type: "id", types: definitions, settingsByType },
    settings: normalizeValueSettings(settings, DEFAULT_BASE_DECODER_SETTINGS),
  })
    .resolveDecoder()
    .decode(object).value;
}

const SESSION = "MASTestApp.MastgSession";
const BOX = "MASTestApp.MastgBox";

describe("swiftFieldsOf()", () => {
  const decodable = { type: "id", settings: DEFAULT_BASE_DECODER_SETTINGS };
  // A subclass of NSObject.
  const newSession = (): ObjC.Object => ObjC.classes[SESSION].alloc().init();
  // A class without one of Objective-C, from a function of the app: the bridge would call its initializer with new machine code,
  // which iOS forbids without a jailbreak.
  function newBox(): NativePointer {
    const { address } = Process.enumerateModules()
      .filter((module) => module.name.startsWith("MASTestApp"))
      .flatMap((module) => findTypeMethods(module, "MASTestApp.MastgTest"))
      .find(({ name }) => name.startsWith("MASTestApp.MastgTest.box("))!;
    return new NativeFunction(address, "pointer", [])();
  }

  const fieldsOfClass: InputTypes = { [SESSION]: { decoder: "fields" }, [BOX]: { decoder: "fields" } };

  it("shows the fields of a Swift class, also in a collection", () => {
    const session = { type: SESSION, value: { logins: 0 } };
    const array = ObjC.classes.NSArray.arrayWithObject_(newSession()).handle;

    expect(decodeInObjc(newSession().handle, { types: fieldsOfClass })).toEqual(session);
    expect(decodeInObjc(newBox(), { types: fieldsOfClass })).toEqual({ type: BOX, value: { value: 7 } });
    expect(decodeInObjc(array, { types: fieldsOfClass })).toEqual({ type: "NSArray", value: [session] });
  });

  it("decodes a field with the settings of its Swift type or of its class", () => {
    const session = newSession().handle;
    expect(decodeInObjc(session, { types: { ...fieldsOfClass, "Swift.Int": { decoder: "hex" } } })).toEqual({
      type: SESSION,
      value: { logins: "0x0" },
    });
  });

  it("shows only the named fields", () => {
    expect(decodeInObjc(newBox(), { decoder: { fields: ["value"] } })).toEqual({ value: 7 });
  });

  it("shows an object in a field as anywhere else in the hook", () => {
    // The scene delegate of SwiftUI is a Swift class, whose `window` UIKit asks for.
    const delegate = ObjC.classes.UIApplication.sharedApplication().connectedScenes().anyObject().delegate();
    const window = swiftFieldsOf(delegate.$class.handle, decodable).find(({ name }) => name === "window")!;
    expect(window.type).toBe("id");
    expect(String(window.read(delegate.handle))).toBe(String(delegate.window().handle));
  });

  it("shows an empty field as null", () => {
    // The app has no delegate of its own.
    const delegate = ObjC.classes.UIApplication.sharedApplication().delegate();
    expect(decodeInObjc(delegate.handle, { decoder: { fields: ["fallbackDelegate"] } })).toEqual({ fallbackDelegate: null });
  });

  it("has no fields for a class of Objective-C", () => {
    expect(swiftFieldsOf(ObjC.classes.NSObject.handle, decodable)).toEqual([]);
  });

  it("prefers the text of a Swift class that describes itself", () => {
    // It is a `CustomDebugStringConvertible`.
    const createInstance = new NativeFunction(Module.getGlobalExportByName("class_createInstance"), "pointer", ["pointer", "size_t"]);
    const keyPath = createInstance(ObjC.classes._TtCs10AnyKeyPath.handle, 0);
    expect([keyPath, newBox()].map((object) => objcObjects.ruleFor(typeOfObject(object)).decoder)).toEqual(["string", "reference"]);
  });

  describe("in a Swift hook", () => {
    it("shows a UITextField as in an Objective-C hook", async () => {
      const shown = await new Promise<unknown>((resolve, reject) =>
        ObjC.schedule(ObjC.mainQueue, () => {
          try {
            const field = ObjC.classes.UITextField.alloc().init();
            field.setText_(ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String("secret")));
            resolve(decodeInSwift("__C.UITextField", field.handle));
          } catch (e) {
            reject(e);
          }
        }),
      );

      expect(shown).toEqual({ text: "secret", placeholder: null, accessibilityIdentifier: null, isSecureTextEntry: false });
    });

    // As a Swift hook shows a value of the declared type.
    const decodeInSwift = (type: string, value: unknown, settings: InputParamSettings<DecoderChoice> = {}): unknown =>
      new SwiftDecoderResolver({ type, settings: normalizeValueSettings(settings, DEFAULT_BASE_DECODER_SETTINGS) }).resolveDecoder().decode(value)
        .value;
    const sceneDelegate = (): ObjC.Object => ObjC.classes.UIApplication.sharedApplication().connectedScenes().anyObject().delegate();

    it("shows a Swift object as in an Objective-C hook, also one that Objective-C code passes on", () => {
      const session = newSession();
      const value = `${SESSION}@${String(session.handle)}`;
      expect(decodeInSwift(SESSION, session.handle)).toBe(value);
      expect(decodeInSwift(SESSION, session.handle, { decoder: "fields" })).toEqual({ logins: 0 });
      expect(decodeInSwift("__C.NSObject", session.handle)).toEqual({ type: SESSION, value });
      expect(decodeInSwift("__C.NSArray", ObjC.classes.NSArray.arrayWithObject_(session).handle)).toEqual([{ type: SESSION, value }]);
    });

    it("shows the text of a class that describes itself, up to maxLength characters, also in a field", () => {
      const fields = { decoder: { fields: ["sceneBridge"] } };
      const { sceneBridge } = decodeInSwift("SwiftUI.AppSceneDelegate", sceneDelegate().handle, fields) as Record<string, unknown>;
      expect(String(sceneBridge)).toMatch(/^SceneBridge: /);
      const { sceneBridge: cut } = decodeInSwift("SwiftUI.AppSceneDelegate", sceneDelegate().handle, { ...fields, maxLength: 11 }) as Record<
        string,
        unknown
      >;
      expect(cut).toBe("SceneBridge...");
    });

    it("shows the name of a class without a text with `decoder: string`", () => {
      expect(decodeInSwift(BOX, newBox(), { decoder: "string" })).toBe(BOX);
    });

    it("shows only the address of what is no object", () => {
      const memory = Memory.alloc(64);
      expect(decodeInSwift(BOX, memory)).toBe(memory.toString());
    });

    it("calls the methods that Objective-C can call too", () => {
      const text = ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String("https://example.org/a"));
      const url = ObjC.classes.NSURL.URLWithString_(text);

      expect(decodeInSwift("__C.NSURL", url.handle, { decoder: { call: ["host", "scheme"] } })).toEqual({ host: "example.org", scheme: "https" });
      expect(decodeInSwift(SESSION, newSession().handle, { decoder: { fields: ["logins"], call: "isProxy" } })).toEqual({
        logins: 0,
        isProxy: false,
      });
      expect(decodeInSwift(BOX, newBox(), { decoder: { call: "echo" } })).toMatch(/^MASTestApp\.MastgBox@0x/);
    });

    it("checks an object that a field doesn't keep alive", () => {
      const type = `Swift.Unmanaged<${BOX}>`;
      const unmanaged = (object: NativePointer) => decodeInSwift(type, valueAt(metadataOf(Swift.type(type)!), Memory.alloc(8).writePointer(object)));
      const freed = Memory.alloc(64);
      const box = newBox();
      expect(unmanaged(box)).toEqual({ _value: `${BOX}@${box}` });
      expect(unmanaged(freed)).toEqual({ _value: freed.toString() });
    });
  });
});
