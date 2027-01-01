import Swift from "frida-swift-bridge";
import { metadataOf } from "frida-swift-bridge/abi";
import { findSwiftTypes } from "../swiftRuntimeTypes";
import { SwiftWitnessReceiver } from "./swiftReceivers";

const typeNamed = (name: string): NativePointer => metadataOf(Swift.type(name)!).handle;

describe("SwiftWitnessReceiver", () => {
  for (const [kind, name, subclass] of [
    ["a struct", "Foundation.URL", undefined],
    ["an enum", "MASTestApp.MastgDirection", undefined],
    ["a class", "MASTestApp.MastgBaseStore", "MASTestApp.MastgSecureStore"],
  ]) {
    it(`knows the type of ${kind} in a register from everything else that a call can leave there`, () => {
      const receiver = new SwiftWitnessReceiver(findSwiftTypes(name!).get(name!)!.descriptor);
      const others = [NULL, ptr(7), ptr("0xdeadbeefcafef00d"), Memory.alloc(64), Memory.allocUtf8String("frooky"), typeNamed("Swift.Int")];

      expect([...others, ...others].filter((other) => receiver.isTypeOf(other))).toEqual([]);
      expect([receiver.isTypeOf(typeNamed(name!)), receiver.isTypeOf(typeNamed(name!))]).toEqual([true, true]);
      if (subclass) expect(receiver.isTypeOf(typeNamed(subclass))).toBe(true);
    });
  }
});
