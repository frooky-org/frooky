import ObjC from "frida-objc-bridge";
import type { SwiftObject } from "frida-swift-bridge";
import { MAX_DEPTH_MARKER } from "../../../shared/decoders/recursiveDecoder";
import { DEFAULT_DECODER_SETTINGS } from "../../../shared/defaultValues";
import {
  cgFloatType,
  decode,
  decodeAppValue,
  decodeImported,
  decoderFor,
  optionalMetadata,
  tupleMetadata,
  withAppValue,
} from "./swiftDecoderTestSupport";
import { decodeSwiftValue, registerSwiftTypeDecoder } from "./swiftValueDecoder";

// Each test writes a real Swift value into memory, or gets one from MastgTest of the target app, and decodes

describe("SwiftValueDecoder", () => {
  describe("standard library values", () => {
    it("decodes integers, 64-bit ones as decimal strings, a Bool, a Double and a Float", () => {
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
      ]).toEqual(["-1", "9223372036854775807", "18446744073709551615", "9946773765235542529", -2147483648, -4, 250, true, 3.141592653589793, 2.5]);
    });

    it("decodes an Int128 as a decimal string and a raw pointer as its address", () => {
      expect([decode("Swift.Int128", -170141183460469231731687303715884105728n), decode("Swift.UnsafeRawPointer", ptr("0x1234"))]).toEqual([
        "-170141183460469231731687303715884105728",
        "0x1234",
      ]);
    });

    it("decodes a String kept in its two words and one on the heap, up to maxLength bytes, and a Character", () => {
      expect([
        decode("Swift.String", "frooky"),
        decode("Swift.String", "Welcome OWASP MASCon"),
        decode("Swift.String", "Welcome OWASP MASCon", { maxLength: 7 }),
        decode("Swift.Character", { _str: "A" }),
        decode("Swift.Character", { _str: "ü" }, { maxLength: 1 }),
      ]).toEqual(["frooky", "Welcome OWASP MASCon", "Welcome...", "A", "..."]);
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
      ]).toEqual(["3", null, "frooky", null, "3", null]);
    });

    it("decodes a tuple by its element types, as an object only if every element has a label", () => {
      const intDouble = tupleMetadata("Swift.Int", "Swift.Double");

      expect([
        decode("(Swift.Int, Swift.Double)", [int64(-1), 2.5], {}, intDouble),
        decode("(code: Int, ratio: Double)", [int64(-1), 2.5], {}, intDouble),
        decode("(code: Int, Double)", [int64(-1), 2.5], {}, intDouble),
        decode("(name: String, isAdmin: Bool)", ["admin", true], {}, tupleMetadata("Swift.String", "Swift.Bool")),
      ]).toEqual([["-1", 2.5], { code: "-1", ratio: 2.5 }, ["-1", 2.5], { name: "admin", isAdmin: true }]);
    });

    it("decodes an Array element by element, up to maxItems, and an Array in an Array up to maxDepth", () => {
      expect([
        decode("[Int]", [int64(1), int64(2), int64(3)], { maxItems: 2 }, "Swift.Array<Swift.Int>"),
        decode("[String]", ["a", "frooky"], {}, "Swift.Array<Swift.String>"),
        decode("[Character]", [{ _str: "x" }, { _str: "y" }], {}, "Swift.Array<Swift.Character>"),
        decode("[[Int]]", [[int64(1)]], { maxDepth: 1 }, "Swift.Array<Swift.Array<Swift.Int>>"),
      ]).toEqual([["1", "2", "[truncated at 2]"], ["a", "frooky"], ["x", "y"], [MAX_DEPTH_MARKER]]);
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
      expect([decodeAppValue("Swift.Set<Swift.Int>", "intSet"), decodeAppValue("[String: Int]", "dictionary")]).toEqual([["7"], { port: "8080" }]);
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

    it("decodes Data according to byteFormat, up to maxLength bytes, and a URL as its absolute string", () => {
      expect([
        decodeAppValue("Foundation.Data", "textData"),
        decodeAppValue("Foundation.Data", "textData", { maxLength: 3 }),
        decodeAppValue("Foundation.Data", "binaryData"),
        decodeAppValue("Foundation.Data", "textData", { byteFormat: "hex" }),
        decodeAppValue("Foundation.Data", "binaryData", { byteFormat: "string" }),
        decodeAppValue("Foundation.URL", "url"),
      ]).toEqual(["frooky", "fro...", "0x00ff41", "0x66726f6f6b79", "..A", "https://mas.owasp.org/MASTG/"]);
    });
  });

  describe("registered decoders", () => {
    it("decodes a type with a decoder registered for it, and by its fields a value that the decoder doesn't take", () => {
      // The fields as the bridge gives them, of a type that no module has.
      const decodeFields = (fields: object) => decodeSwiftValue(fields, "FrookyTest.Celsius", DEFAULT_DECODER_SETTINGS);
      expect(decodeFields({ degrees: 21.5 })).toEqual({ degrees: 21.5 });

      registerSwiftTypeDecoder("FrookyTest.Celsius", (value) => {
        const { degrees } = value as { degrees?: number };
        return degrees === undefined ? undefined : `${degrees} °C`;
      });

      expect(decodeFields({ degrees: 21.5 })).toBe("21.5 °C");
      expect(decodeFields({ kelvin: 294.65 })).toEqual({ kelvin: 294.65 });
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
        { ratio: 0.5, count: "8" },
        { a: -3, b: 7 },
        { on: true, level: -2, ratio: 2.5 },
        { mixed: { ratio: 0.5, count: "8" }, name: "frooky" },
        { mixed: MAX_DEPTH_MARKER, name: "frooky" },
      ]);
    });

    it("decodes an enum as the name of its case, with its payload", () => {
      expect([
        decode("MASTestApp.MastgColor", "blue"),
        decode("MASTestApp.MastgTest.Direction", "east"),
        decode("MASTestApp.MastgPayload", { number: int64(5) }),
        decode("MASTestApp.MastgPayload", { ratio: 1.5 }),
        decode("MASTestApp.MastgColor?", { some: "red" }, {}, optionalMetadata("MASTestApp.MastgColor")),
      ]).toEqual(["blue", "east", { number: "5" }, { ratio: 1.5 }, "red"]);
    });

    it("decodes a class instance as its address", () => {
      withAppValue("box", (hookValue) => {
        expect(decoderFor("MASTestApp.MastgBox").decode(hookValue).value).toBe((hookValue as SwiftObject).$handle.toString());
      });
    });
  });

  describe("imported C types and Objective-C typed constants, read from memory as their hooks read them", () => {
    it("decodes signed and unsigned imported C integers, 64-bit ones as decimal strings", () => {
      expect([
        decodeImported("__C.CLAuthorizationStatus", Memory.alloc(4).writeS32(-25300)),
        decodeImported("__C.NSDataWritingOptions", Memory.alloc(8).writeU64(uint64("18446744073709551615"))),
        decodeImported("__C.CFComparisonResult", Memory.alloc(8).writeS64(int64("-1"))),
      ]).toEqual([-25300, "18446744073709551615", "-1"]);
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
