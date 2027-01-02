import type { DecodedValue } from "../decoders/framework/decodedValue";
import { decodedValueOf, withObjectClass, withType } from "../decoders/framework/decodedValue";
import type { SetBytes } from "../frookySettings";
import { integerBits, isSetBytes, isSetMap, setBytes, setInteger, setNumber, withSetValue } from "./setValue";

const hex = (bytes: SetBytes) => Array.from(setBytes(bytes));

describe("setBytes()", () => {
  it("reads hex with and without a prefix", () => {
    expect(hex({ hex: "0f23" })).toEqual([0x0f, 0x23]);
    expect(hex({ hex: "0x0f23" })).toEqual([0x0f, 0x23]);
    expect(hex({ hex: "x0f23" })).toEqual([0x0f, 0x23]);
    expect(hex({ hex: "0F 23" })).toEqual([0x0f, 0x23]);
    expect(hex({ hex: "" })).toEqual([]);
  });

  it("rejects hex that isn't whole bytes", () => {
    expect(() => setBytes({ hex: "0f2" })).toThrow(/odd number of digits/);
    expect(() => setBytes({ hex: "0fzz" })).toThrow(/isn't a hex digit/);
  });

  it("reads base64", () => {
    expect(hex({ base64: "ZnJvb2t5" })).toEqual([0x66, 0x72, 0x6f, 0x6f, 0x6b, 0x79]);
  });
});

describe("isSetBytes() and isSetMap()", () => {
  it("tells { hex: ... } and { base64: ... } from the fields of a map", () => {
    expect(isSetBytes({ hex: "0f" })).toBe(true);
    expect(isSetBytes({ base64: "AAEC" })).toBe(true);
    expect(isSetBytes({ hex: "0f", base64: "AAEC" })).toBe(false);
    expect(isSetBytes({ Host: "example.org" })).toBe(false);
    expect(isSetBytes(["0f"])).toBe(false);
    expect(isSetMap({ Host: "example.org" })).toBe(true);
    expect(isSetMap({ hex: "0f" })).toBe(false);
    expect(isSetMap(null)).toBe(false);
  });
});

describe("withSetValue()", () => {
  const original: DecodedValue = { type: "java.lang.Object", name: "key", value: "a.OldKey", objectId: "abc" };

  it("has the id of the new object, not the one of the object that it replaces", () => {
    expect(withSetValue(original, { type: "java.lang.Object", value: "a.NewKey", objectId: "def" })).toEqual({
      type: "java.lang.Object",
      name: "key",
      originalValue: "a.OldKey",
      value: "a.NewKey",
      objectId: "def",
    });
  });

  it("has the class of the new object, and the one that it replaces has its own", () => {
    const valueOf = (type: string, value: unknown) => decodedValueOf("java.lang.Object", "key", withType(type, value));
    const shown = withObjectClass(withSetValue(valueOf("java.util.ArrayList", ["a"]), valueOf("java.lang.String", "b")));

    expect(JSON.stringify(shown)).toBe(
      '{"type":"java.lang.Object","name":"key","originalValue":{"type":"java.util.ArrayList","value":["a"]},"objectClass":"java.lang.String","value":"b"}',
    );
    expect(JSON.parse(JSON.stringify(withObjectClass(withSetValue(original, valueOf("java.lang.String", "b")))))).toEqual({
      type: "java.lang.Object",
      name: "key",
      originalValue: "a.OldKey",
      objectClass: "java.lang.String",
      value: "b",
    });
  });

  it("has no id if the new value has none", () => {
    for (const set of [{ type: "java.lang.Object", value: null }, undefined]) {
      expect(Object.keys(withSetValue(original, set))).not.toContain("objectId");
    }
  });
});

describe("setInteger()", () => {
  const large = (text: string) => ({ $integer: text });

  it("reads an integer that the host sent as text exactly", () => {
    expect(setInteger("int64_t", large("9007199254740993"), 64, true).toString()).toBe("9007199254740993");
    expect(integerBits(setInteger("uint64_t", large("18446744073709551615"), 64, false)).toString()).toBe("0xffffffffffffffff");
    expect(setNumber("double", large("9007199254740992"))).toBe(9007199254740992);
    expect(isSetMap(large("9007199254740993"))).toBe(false);
  });

  it("checks the range of the type", () => {
    expect(() => setInteger("int64_t", large("9223372036854775808"), 64, true)).toThrow(
      "can't set int64_t to 9223372036854775808: is out of the range -9223372036854775808 to 9223372036854775807",
    );
    expect(() => setInteger("uint64_t", large("18446744073709551616"), 64, false)).toThrow("is out of the range");
    expect(() => setInteger("uint8_t", -1, 8, false)).toThrow("is out of the range 0 to 255");
  });

  it("takes -1 for all bits of an unsigned 64-bit type", () => {
    expect(integerBits(setInteger("size_t", -1, 64, false)).toString()).toBe("0xffffffffffffffff");
  });
});
