import type { SwiftObject } from "frida-swift-bridge";
import { addressHashCode } from "../../../shared/utils";
import { decode, decoderFor, withAppValue } from "./swiftDecoderTestSupport";

describe("SwiftHashCodeDecoder", () => {
  it("decodes a class instance with decoder: hashCode as its class, with the hash of its address as hashCode", () => {
    withAppValue("box", (hookValue) => {
      expect(decoderFor("MASTestApp.MastgBox", { decoder: "hashCode" }).decode(hookValue)).toEqual({
        type: "MASTestApp.MastgBox",
        value: "MASTestApp.MastgBox",
        hashCode: addressHashCode((hookValue as SwiftObject).$handle),
      });
    });
  });

  it("decodes a struct, an enum and a String with decoder: hashCode as without a decoder", () => {
    const settings = { decoder: "hashCode" as const };

    expect(decoderFor("Swift.String", settings).decode("abc")).toEqual({ type: "Swift.String", value: "abc" });
    expect([decode("MASTestApp.MastgColor", "blue", settings), decode("Swift.Int", int64(-1), settings)]).toEqual(["blue", "-1"]);
  });
});
