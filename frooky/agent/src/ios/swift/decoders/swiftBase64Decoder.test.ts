import { decode, decodeAppValue, optionalMetadata } from "./swiftDecoderTestSupport";

describe("SwiftBase64Decoder", () => {
  it("decodes a String and Data as text, bytes that aren't text as hex, up to maxLength bytes, and nil as null", () => {
    expect([
      decode("Swift.String", "ZnJvb2t5", { decoder: "base64" }),
      decode("Swift.String?", { some: "ZnJvb2t5" }, { decoder: "base64" }, optionalMetadata("Swift.String")),
      decodeAppValue("Foundation.Data", "base64Data", { decoder: "base64" }),
      decodeAppValue("A", "base64Data", { decoder: "base64" }),
      decode("A", "ZnJvb2t5", { decoder: "base64" }, "Swift.String"),
      decode("Swift.String", "AP8=", { decoder: "base64" }),
      decode("Swift.String", "ZnJvb2t5", { decoder: "base64", maxLength: 3 }),
      decode("Swift.String?", null, { decoder: "base64" }, optionalMetadata("Swift.String")),
    ]).toEqual(["frooky", "frooky", "frooky", "frooky", "frooky", "0x00ff", "fro...", null]);
  });
});
