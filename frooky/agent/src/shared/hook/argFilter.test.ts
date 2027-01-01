import { ObjectId, TypedValue } from "../decoders/framework/decodedValue";
import type { ArgFilter } from "../frookySettings";
import { compileArgFilter } from "./argFilter";

function matches(filter: ArgFilter, value: unknown): boolean {
  return compileArgFilter(filter)(value);
}

describe("compileArgFilter()", () => {
  it("compares the whole value with equals", () => {
    expect(matches({ equals: 7 }, 7)).toBe(true);
    expect(matches({ equals: 7 }, 70)).toBe(false);
    expect(matches({ equals: -1 }, -1)).toBe(true);
    expect(matches({ equals: 1.5 }, 1.5)).toBe(true);
    expect(matches({ equals: "button_click" }, "button_click")).toBe(true);
    expect(matches({ equals: "button" }, "button_click")).toBe(false);
    expect(matches({ equals: "" }, "")).toBe(true);
    expect(matches({ equals: false }, false)).toBe(true);
    expect(matches({ equals: false }, true)).toBe(false);
  });

  it("takes the name of a constant as its number, also if the event has no name for it", () => {
    const matchesNamed = (equals: string, value: unknown) =>
      compileArgFilter(
        { equals },
        { ENCRYPT_MODE: 1, PUBLIC_KEY: 1, FOREGROUND: 0x10000000, TOP: 0x80000000, NONE: 0, LARGE: "9223372036854775807" },
      )(value);

    // Several constants have the value, so `constant` shows the number, or the first name in a table of frooky.
    expect([1, "ENCRYPT_MODE"].map((value) => matchesNamed("PUBLIC_KEY", value))).toEqual([true, true]);
    expect([2, "FOREGROUND", "1x"].map((value) => matchesNamed("PUBLIC_KEY", value))).toEqual([false, false, false]);
    expect(matchesNamed("TOP", -0x80000000)).toBe(true);
    expect(matchesNamed("LARGE", "9223372036854775807")).toBe(true);
    // `bitmask` shows the bits without a name together.
    expect([["READ", "0x10000000"], ["0x30000000"], ["READ", "0x20000000"], []].map((value) => matchesNamed("FOREGROUND", value))).toEqual([
      true,
      true,
      false,
      false,
    ]);
    expect(matchesNamed("NONE", ["0x4"])).toBe(false);
    expect(compileArgFilter({ not: { equals: "PUBLIC_KEY" } }, { ENCRYPT_MODE: 1, PUBLIC_KEY: 1 })(1)).toBe(false);
  });

  it("compares integers beyond 2^53, which decoders return as text, exactly with equals", () => {
    expect(matches({ equals: 200 }, "200")).toBe(true);
    expect(matches({ equals: "9223372036854775807" }, "9223372036854775807")).toBe(true);
    expect(matches({ equals: "9223372036854775806" }, "9223372036854775807")).toBe(false);
  });

  it("compares a number decoded as hex with equals, as the number it shows", () => {
    expect(matches({ equals: 0xc }, "0xc")).toBe(true);
    expect(matches({ equals: 12 }, "0x0C")).toBe(true);
    expect(matches({ equals: 13 }, "0xc")).toBe(false);
    expect(matches({ equals: "0xc" }, "0xc")).toBe(true);
    expect(matches({ equals: "0xffffffffffffffff" }, "0xffffffffffffffff")).toBe(true);
    expect(matches({ not: { equals: 0 } }, "0x0")).toBe(false);
    expect(matches({ equals: 2 }, ["0x1", "0x2"])).toBe(true);
  });

  it("compares 32-bit integers by their bits with equals, signed or unsigned", () => {
    expect(matches({ equals: 0x80000000 }, -2147483648)).toBe(true);
    expect(matches({ equals: -2147483648 }, 2147483648)).toBe(true);
    expect(matches({ equals: 0xffffffff }, -1)).toBe(true);
    expect(matches({ equals: -1 }, "0xffffffff")).toBe(true);
    expect(matches({ equals: 0x7fffffff }, -2147483648)).toBe(false);
    // A larger integer with the same lower 32 bits.
    expect(matches({ equals: 5 }, 2 ** 32 + 5)).toBe(false);
    // A text isn't compared by its bits.
    expect(matches({ equals: 0x80000000 }, "-2147483648")).toBe(false);
  });

  it("compares a float with the decimal number it stands for", () => {
    const float = Math.fround;
    expect(matches({ equals: 3.14 }, float(3.14))).toBe(true);
    expect(matches({ equals: 3.14 }, float(3.15))).toBe(false);
    expect(matches({ equals: 3.14 }, 3.1400001)).toBe(false);
    // float(3.14) is above 3.14, float(0.7) below 0.7
    expect([float(3.14), float(3.15)].map((value) => matches({ max: 3.14 }, value))).toEqual([true, false]);
    expect([float(0.7), float(0.69)].map((value) => matches({ min: 0.7 }, value))).toEqual([true, false]);
    // whole numbers stay exact: float(2147483647) is 2147483648
    expect(matches({ equals: 2147483647 }, 2147483648)).toBe(false);
    expect(matches({ max: 2147483647 }, 2147483648)).toBe(false);
  });

  it("compares text with equals as it is, also if it looks like another way to write the number", () => {
    expect(["7", "007", "7.0"].map((value) => matches({ equals: 7 }, value))).toEqual([true, false, false]);
    expect(matches({ equals: "7" }, "0x7")).toBe(false);
  });

  it("includes both ends of min and max, and either can be left out", () => {
    const range = { min: 10, max: 34 };
    expect([9, 10, 20, 34, 35].map((value) => matches(range, value))).toEqual([false, true, true, true, false]);
    expect([9, 10, 35].map((value) => matches({ min: 10 }, value))).toEqual([false, true, true]);
    expect([9, 34, 35].map((value) => matches({ max: 34 }, value))).toEqual([true, true, false]);
    expect(matches({ min: 3.14 }, 3.14)).toBe(true);
  });

  it("compares 64-bit integers with min and max", () => {
    expect(matches({ min: 100 }, "200")).toBe(true);
    expect(matches({ max: 100 }, "200")).toBe(false);
    expect(matches({ max: -1 }, "-9223372036854775808")).toBe(true);
    expect(matches({ max: Number.MAX_SAFE_INTEGER }, "9007199254740992")).toBe(false);
    expect(matches({ min: 0 }, "18446744073709551615")).toBe(true);
  });

  it("compares infinity with min and max, as each language writes it, and NaN only with equals", () => {
    expect(["inf", "Infinity", "-inf", "-Infinity", "nan"].map((value) => matches({ min: 0 }, value))).toEqual([true, true, false, false, false]);
    expect(["-inf", "-Infinity"].map((value) => matches({ max: 0 }, value))).toEqual([true, true]);
    expect(matches({ equals: "nan" }, "nan")).toBe(true);
  });

  it("matches only numbers with min and max", () => {
    for (const value of ["hello", "", "   ", "100abc", "0x", "0x7g", "0x48656c...", true, null, NaN]) {
      expect(matches({ min: 0 }, value)).toBe(false);
    }
  });

  it("compares a number decoded as hex with min and max", () => {
    expect(["0xc", "0x7f"].map((value) => matches({ min: 100 }, value))).toEqual([false, true]);
    expect(["0xc", "0x7f"].map((value) => matches({ max: 100 }, value))).toEqual([true, false]);
  });

  it("compares the start of the text with startsWith, also in numbers", () => {
    expect(matches({ startsWith: "button_" }, "button_click")).toBe(true);
    expect(matches({ startsWith: "button_" }, "a button_click")).toBe(false);
    expect(matches({ startsWith: "b.tton" }, "button")).toBe(false);
    expect(matches({ startsWith: "42" }, 4200)).toBe(true);
    expect(matches({ not: { startsWith: "/data/" } }, "/proc/self")).toBe(true);
  });

  it("finds text with contains and matches, also in numbers", () => {
    expect(matches({ contains: "token=" }, "https://mas.owasp.org/?token=abc")).toBe(true);
    expect(matches({ contains: "t.ken" }, "token")).toBe(false);
    expect(matches({ contains: "Token" }, "token")).toBe(false);
    expect(matches({ matches: "^button_" }, "button_click")).toBe(true);
    expect(matches({ matches: "^button_" }, "a button_click")).toBe(false);
    expect(matches({ matches: "^(3|5)$" }, 5)).toBe(true);
    const matchesToken = compileArgFilter({ matches: "token" });
    expect([1, 2, 3].map(() => matchesToken("a token"))).toEqual([true, true, true]);
  });

  it("matches the opposite with not, including null", () => {
    expect([9, 10, 34, 35].map((value) => matches({ not: { min: 10, max: 34 } }, value))).toEqual([true, false, false, true]);
    expect(matches({ not: { equals: -1 } }, -1)).toBe(false);
    expect(matches({ not: { contains: "http" } }, "ftp://")).toBe(true);
    expect(matches({ equals: "null" }, null)).toBe(false);
    expect(matches({ not: { equals: "a" } }, null)).toBe(true);
  });

  it("matches a list if one of its elements matches", () => {
    const flags = ["O_WRONLY", "O_CREAT"];
    expect(matches({ equals: "O_CREAT" }, flags)).toBe(true);
    expect(matches({ equals: "O_RDWR" }, flags)).toBe(false);
    expect(matches({ not: { equals: "O_CREAT" } }, flags)).toBe(false);
    expect(matches({ not: { equals: "O_RDWR" } }, flags)).toBe(true);
    expect(matches({ contains: "" }, [])).toBe(false);
  });

  it("matches an object if one of its fields matches, but not by what these contain", () => {
    const fd = { fd: 42, path: "/data/user/0/app/files/token.txt" };
    expect(matches({ matches: "^/data/" }, fd)).toBe(true);
    expect(matches({ equals: 42 }, fd)).toBe(true);
    expect(matches({ contains: "path" }, fd)).toBe(false);
    expect(matches({ equals: "deep" }, { list: ["deep"] })).toBe(false);
  });

  it("matches the inner value of a value decoded with its runtime type", () => {
    const object = new TypedValue("java.lang.String", "token");
    expect(matches({ equals: "token" }, object)).toBe(true);
    expect(matches({ contains: "String" }, object)).toBe(false);
    expect(matches({ equals: "token" }, [object])).toBe(true);
    expect(matches({ equals: "token" }, { key: object })).toBe(true);
  });

  it("matches an object that has an objectId by its value, and not by the id", () => {
    const app = { session: new ObjectId({ user: "alice" }, "75da55a"), token: new ObjectId("tok_secret", "1f2e3d4", true) };

    expect(matches({ fields: { session: { fields: { user: { equals: "alice" } } } } }, app)).toBe(true);
    expect(matches({ fields: { token: { startsWith: "tok_" } } }, app)).toBe(true);
    expect(matches({ equals: "tok_secret" }, app)).toBe(true);
    expect(matches({ fields: { token: { contains: "1f2e3d4" } } }, app)).toBe(false);
    expect(matches({ fields: { token: { equals: true } } }, app)).toBe(false);
  });

  it("matches an object of the app that has the fields 'type' and 'value' by these and its other fields", () => {
    const card = { type: "card", value: 5, id: 1 };
    const filters: ArgFilter[] = [
      { fields: { type: { equals: "card" } } },
      { fields: { value: { equals: 5 }, id: { equals: 1 } } },
      { equals: "card" },
      { equals: 1 },
    ];

    for (const value of [card, new TypedValue("com.example.Card", card)]) {
      expect(filters.map((filter) => matches(filter, value))).toEqual([true, true, true, true]);
      expect(filters.map((filter) => matches({ fields: { card: filter } }, { card: value }))).toEqual([true, true, true, true]);
    }
  });

  it("compares the name of a constant by its number too, if it knows the constants", () => {
    const matchesNamed = (filter: ArgFilter, value: unknown) => compileArgFilter(filter, { NONE: 0, ONE: 1, TWO: 2 })(value);

    expect([{ equals: 1 }, { equals: "ONE" }, { min: 1 }, { startsWith: "O" }].map((filter) => matchesNamed(filter, "ONE"))).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect([{ equals: 2 }, { max: 0 }, { contains: "1" }, { not: { equals: 1 } }].map((filter) => matchesNamed(filter, "ONE"))).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(matchesNamed({ equals: 2 }, ["ONE", "TWO"])).toBe(true);
    expect(matchesNamed({ equals: 7 }, 7)).toBe(true);
    expect(matches({ equals: 1 }, "ONE")).toBe(false);
  });

  it("compares the name of a constant by its number beyond 2^53, which is text, and by its boolean", () => {
    const constants = { ONE: 1, NOT_FOUND: "9223372036854775807", ALL: -1, DEBUG: true };
    const matchesNamed = (filter: ArgFilter, value: unknown) => compileArgFilter(filter, constants)(value);

    expect(matchesNamed({ equals: "9223372036854775807" }, "NOT_FOUND")).toBe(true);
    expect(matchesNamed({ equals: "9223372036854775806" }, "NOT_FOUND")).toBe(false);
    expect(matchesNamed({ min: 1 }, "NOT_FOUND")).toBe(true);
    expect(matchesNamed({ max: 1 }, "NOT_FOUND")).toBe(false);
    // The same 64 bits
    expect(matchesNamed({ equals: "18446744073709551615" }, ["ALL"])).toBe(true);
    expect(matchesNamed({ equals: -1 }, ["ALL"])).toBe(true);
    expect([true, false].map((equals) => matchesNamed({ equals }, "DEBUG"))).toEqual([true, false]);
    // As text that looks like the number
    expect(matchesNamed({ equals: "1" }, "ONE")).toBe(false);
  });

  it("matches specific named fields of an object or map with fields", () => {
    const request = { isForMainFrame: false, isRedirect: true, method: "POST", url: "https://example.org/login" };

    expect(matches({ fields: { isForMainFrame: { equals: false } } }, request)).toBe(true);
    expect(matches({ fields: { isForMainFrame: { equals: true } } }, request)).toBe(false);
    expect(matches({ fields: { isRedirect: { equals: true }, method: { equals: "POST" } } }, request)).toBe(true);
    expect(matches({ fields: { isRedirect: { equals: true }, method: { equals: "GET" } } }, request)).toBe(false);
  });

  it("matches nested fields and runtime-typed wrappers at every level", () => {
    const wrapped = new TypedValue("com.example.Session", {
      token: new TypedValue("java.lang.String", "tok_secret"),
      user: new TypedValue("com.example.AdminUser", { name: "alice", roles: ["viewer", "admin"] }),
    });

    expect(matches({ fields: { token: { startsWith: "tok_" } } }, wrapped)).toBe(true);
    expect(matches({ fields: { user: { fields: { name: { equals: "alice" }, roles: { equals: "admin" } } } } }, wrapped)).toBe(true);
    expect(matches({ fields: { user: { fields: { name: { equals: "bob" } } } } }, wrapped)).toBe(false);
  });

  it("supports not around fields and inside fields, while returning false when a named field is missing", () => {
    const request = { isForMainFrame: false, status: 200 };

    expect(matches({ not: { fields: { isForMainFrame: { equals: true } } } }, request)).toBe(true);
    expect(matches({ not: { fields: { isForMainFrame: { equals: false } } } }, request)).toBe(false);
    expect(matches({ fields: { status: { not: { equals: 404 } } } }, request)).toBe(true);
    expect(matches({ fields: { status: { not: { equals: 200 } } } }, request)).toBe(false);
    expect(matches({ fields: { missing: { not: { equals: 1 } } } }, request)).toBe(false);
    expect(matches({ fields: { toString: { not: { equals: 1 } } } }, request)).toBe(false);
  });

  it("rejects arrays, null and primitives for fields, unless negated at the top level", () => {
    const byIndex = { fields: { "0": { equals: "a" } } };
    const byLength = { fields: { length: { equals: 1 } } };

    for (const value of [["a"], [], null, undefined, "a", 42, true]) {
      expect(matches(byIndex, value)).toBe(false);
      expect(matches(byLength, value)).toBe(false);
    }
    expect(matches({ not: byIndex }, null)).toBe(true);
    expect(matches({ not: byIndex }, ["a"])).toBe(true);
  });

  it("passes filter constants to nested fields", () => {
    const matchesNamed = (filter: ArgFilter, value: unknown) => compileArgFilter(filter, { READ: 1, WRITE: 2 })(value);

    expect(matchesNamed({ fields: { mode: { equals: 2 } } }, { mode: "WRITE" })).toBe(true);
    expect(matchesNamed({ fields: { mode: { equals: 1 } } }, { mode: "WRITE" })).toBe(false);
  });

  it("throws for an invalid regular expression, min greater than max, or empty fields", () => {
    expect(() => compileArgFilter({ matches: "(?i)text" })).toThrow();
    expect(() => compileArgFilter({ not: { min: 34, max: 10 } })).toThrow("min 34 is greater than max 10");
    expect(() => compileArgFilter({ fields: { url: { matches: "(?i)http" } } })).toThrow();
    expect(() => compileArgFilter({ fields: {} })).toThrow("at least one field");
  });
});
