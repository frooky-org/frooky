import { toHex } from "../../shared/bytes";
import { javaReference } from "./javaReference";
import { readByteArray, readJavaString } from "./jni";

describe("javaReference()", () => {
  it("refers to a new Java string or byte array", () => {
    expect(readJavaString(javaReference("Grüezi 📱"), Infinity)).toBe("Grüezi 📱");
    expect(toHex(readByteArray(javaReference(new Uint8Array([0, 127, 255])), Infinity)[0])).toBe("0x007fff");
    expect(toHex(readByteArray(javaReference(new Uint8Array(0)), Infinity)[0])).toBe("0x");
  });
});
