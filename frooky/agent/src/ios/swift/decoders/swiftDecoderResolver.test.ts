import ObjC from "frida-objc-bridge";
import { resolveType } from "frida-swift-bridge/abi";
import { addressHashCode } from "../../../shared/utils";
import { supportsCustomDecoderType } from "./swiftDecoderResolver";
import { decode, decoderFor, optionalMetadata, tupleMetadata } from "./swiftDecoderTestSupport";

// The values are real Swift values, handed to the decoder as a hook gets them (swiftDecoderTestSupport.ts).
describe("SwiftDecoderResolver", () => {
  it("decodes a String and a Character, also declared without their module", () => {
    expect(decoderFor("String").decoderName).toBe("SwiftStringDecoder");
    expect(decoderFor("Swift.Character").decoderName).toBe("SwiftStringDecoder");
    expect([
      decode("Swift.String", "abc"),
      decode("String", "abc", {}, "Swift.String"),
      decode("Swift.Character", { _str: "A" }),
      decode("Character", { _str: "ü" }, { maxLength: 2 }, "Swift.Character"),
    ]).toEqual(["abc", "abc", "A", "ü"]);
  });

  it("decodes other types with SwiftValueDecoder, and names a type declared without its module by its full name", () => {
    expect(decoderFor("Int").decoderName).toBe("SwiftValueDecoder");
    expect(decoderFor("Int16").declaredType).toBe("Swift.Int16");
    expect([decode("Int16", -7, {}, "Swift.Int16"), decode("Int", -1, {}, "Swift.Int"), decode("Bool", true, {}, "Swift.Bool")]).toEqual([
      -7,
      "-1",
      true,
    ]);
  });

  // A hook gets an Objective-C object as its pointer.
  it("decodes an Objective-C object by its class, and an Optional of one as null for nil", () => {
    const nsString = ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String("1.5"));
    expect(decoderFor("__C.NSString").decode(nsString.handle).value).toEqual({ type: "NSString", value: "1.5" });
    expect(decode("Swift.Optional<__C.NSString>", null, {}, optionalMetadata(resolveType("__C.NSString")!))).toBeNull();
  });

  it("decodes an Objective-C object with decoder: hashCode as its class, with the hash of its address as hashCode", () => {
    const dictionary = ObjC.classes.NSMutableDictionary.dictionary();
    const decoder = decoderFor("Swift.Optional<__C.NSDictionary>", { decoder: "hashCode" });

    expect(decoder.decode(dictionary.handle)).toEqual({
      type: "Swift.Optional<__C.NSDictionary>",
      value: "NSDictionary",
      hashCode: addressHashCode(dictionary.handle),
    });
    expect(decoder.decoderName).toBe("SwiftHashCodeDecoder");
  });

  it("decodes an enum case, a tuple with labels, an Optional declared with ? and an Array declared with sugar", () => {
    expect([
      decode("MASTestApp.MastgTest.Direction", "east"),
      decode("(code: Int, ratio: Double)", [-1, 2.5], {}, tupleMetadata("Swift.Int", "Swift.Double")),
      decode("Int?", { some: -1 }, {}, optionalMetadata("Swift.Int")),
      decode("Int?", null, {}, optionalMetadata("Swift.Int")),
      decode("[String]", ["a", "b", "c"], { maxItems: 2 }, "Swift.Array<Swift.String>"),
      decode("Character?", { some: { _str: "A" } }, {}, optionalMetadata("Swift.Character")),
    ]).toEqual(["east", { code: "-1", ratio: 2.5 }, "-1", null, ["a", "b", "[truncated at 2]"], "A"]);
  });

  it("decodes a generic struct of the standard library, and an Optional of it", () => {
    const range = { lowerBound: 1, upperBound: 32 };
    const optionalRange = optionalMetadata("Swift.Range<Swift.Int>");

    expect([
      decode("Swift.Range<Swift.Int>", range),
      decode("Swift.Optional<Swift.Range<Swift.Int>>", { some: range }, {}, optionalRange),
      decode("Swift.Optional<Swift.Range<Swift.Int>>", null, {}, optionalRange),
    ]).toEqual([{ lowerBound: "1", upperBound: "32" }, { lowerBound: "1", upperBound: "32" }, null]);
  });

  it("picks the decoder of decoder: string, hex, base64, constants and bitmask, and throws for an unknown decoder", () => {
    expect(
      [
        decoderFor("Swift.String", { decoder: "string" }),
        decoderFor("Foundation.Data", { decoder: "string" }),
        decoderFor("Swift.Optional<Foundation.Data>", { decoder: "string" }),
        decoderFor("Foundation.Data?", { decoder: "string" }),
        decoderFor("Swift.Int32", { decoder: "hex" }),
        decoderFor("Swift.String", { decoder: "base64" }),
        decoderFor("Swift.Int", { decoder: "constant", decoderOptions: { constants: { A: 1 } } }),
        decoderFor("Swift.UInt", { decoder: "bitmask", decoderOptions: { constants: { A: 1 } } }),
      ].map((decoder) => decoder.decoderName),
    ).toEqual([
      "SwiftStringDecoder",
      "SwiftDataStringDecoder",
      "SwiftDataStringDecoder",
      "SwiftDataStringDecoder",
      "SwiftHexDecoder",
      "SwiftBase64Decoder",
      "SwiftConstantsDecoder",
      "SwiftBitmaskDecoder",
    ]);
    expect(() => decoderFor("Swift.String", { decoder: "getters" as any })).toThrow();
  });

  describe("supportsCustomDecoderType()", () => {
    it("allows hex on text, Data and numbers, base64 on text and Data, constants and bitmask on integers and option sets, and all on generics and Any", () => {
      expect([
        supportsCustomDecoderType("Foundation.Data?", "hex"),
        supportsCustomDecoderType("Swift.Optional<Swift.Double>", "hex"),
        supportsCustomDecoderType("__C.UIFontWeight", "hex"),
        supportsCustomDecoderType("Foundation.Data", "base64"),
        supportsCustomDecoderType("__C.CLAuthorizationStatus", "constant"),
        supportsCustomDecoderType("UInt8?", "bitmask"),
        supportsCustomDecoderType("Foundation.JSONEncoder.OutputFormatting", "bitmask"),
        supportsCustomDecoderType("Foundation.JSONEncoder.OutputFormatting?", "constant"),
        supportsCustomDecoderType("A", "hex"),
        supportsCustomDecoderType("Swift.Optional<A>", "base64"),
        supportsCustomDecoderType("A.Element", "constant"),
        supportsCustomDecoderType("Any", "bitmask"),
      ]).toEqual(Array(12).fill(true));
    });

    it("rejects the other types, and the resolver throws for them", () => {
      expect([
        supportsCustomDecoderType("Swift.Bool", "hex"),
        supportsCustomDecoderType("Swift.Int", "base64"),
        supportsCustomDecoderType("Swift.Double", "constant"),
        supportsCustomDecoderType("Swift.String", "bitmask"),
        supportsCustomDecoderType("Swift.Range<Swift.Int>", "bitmask"),
      ]).toEqual([false, false, false, false, false]);
      expect(() => decoderFor("Swift.Bool", { decoder: "hex" })).toThrow("decoder 'hex' doesn't decode a value of type 'Swift.Bool'");
    });
  });
});
