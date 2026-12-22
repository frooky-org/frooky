import { decode, decodeAppValue, optionalMetadata } from "./swiftDecoderTestSupport";

describe("SwiftStringDecoder", () => {
  it("decodes Data as UTF-8 text, a value that isn't text as its decoded value in JSON, up to maxLength bytes, and nil as null", () => {
    expect([
      decodeAppValue("Foundation.Data", "textData", { decoder: "string" }),
      decodeAppValue("A", "textData", { decoder: "string" }),
      decodeAppValue("A", "textData", { decoder: "string", maxLength: 3 }),
      decode("A", { _str: "ü" }, { decoder: "string" }, "Swift.Character"),
      decode("Swift.Int", int64(42), { decoder: "string" }),
      decode("MASTestApp.MastgPair32", { a: -3, b: 7 }, { decoder: "string" }),
      decode("MASTestApp.MastgPair32", { a: -3, b: 7 }, { decoder: "string", maxLength: 5 }),
      decode("Swift.String?", null, { decoder: "string" }, optionalMetadata("Swift.String")),
    ]).toEqual(["frooky", "frooky", "fro...", "ü", "42", '{"a":-3,"b":7}', '{"a":...', null]);
  });
});
