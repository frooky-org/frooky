import { DEFAULT_DECODER_SETTINGS, DEFAULT_FROOKY_SETTINGS } from "../shared/defaultValues";
import type { InputFrookyConfig } from "../shared/frookyConfig";
import { normalizeKindHooks } from "../shared/hook/hookKind";
import { logger } from "../shared/logger";
import { parseCStruct, withParsedCStructs } from "./cStructText";
import { NativeDecoderResolver } from "./decoders/nativeDecoderResolver";
import { resolveNamedTypes } from "./decoders/nativeTypeResolver";
import { nativeHookKind } from "./nativeHookKind";

const REPORT = `
// what a decompiler or a header has
typedef struct report {
    uint8_t version;            /* 1 or 2 */
    const uint8_t *payload;
    uint32_t payload_len;
    char label[12];
    struct point origin, *points;
    unsigned short point_count;
    void (*on_sent)(struct report *, int);
    unsigned long long ids[0x2];
} report_t;`;

describe("parseCStruct()", () => {
  it("reads the fields of a struct as copied from C, with comments, several names per type and a callback", () => {
    expect(parseCStruct(REPORT).fields).toEqual([
      ["uint8_t", "version"],
      ["const uint8_t *", "payload"],
      ["uint32_t", "payload_len"],
      ["char[12]", "label"],
      ["struct point", "origin"],
      ["struct point *", "points"],
      ["unsigned short", "point_count"],
      ["void *", "on_sent"],
      ["unsigned long long[2]", "ids"],
    ]);
  });

  it("takes the body alone, and one line", () => {
    expect(parseCStruct("{ int x; int y; }").fields).toEqual([
      ["int", "x"],
      ["int", "y"],
    ]);
    expect(parseCStruct("struct node { struct node *next; char **names; int values[4]; };").fields).toEqual([
      ["struct node *", "next"],
      ["char **", "names"],
      ["int[4]", "values"],
    ]);
  });

  it("drops the qualifiers of a pointer, and reads the length of an array as C does", () => {
    expect(parseCStruct("struct s { const char *const name, kind; char *restrict out; int a[16U], b[010]; };").fields).toEqual([
      ["const char *", "name"],
      ["const char", "kind"],
      ["char *", "out"],
      ["int[16]", "a"],
      ["int[8]", "b"],
    ]);
  });

  it("says what it can't read, and what to write instead", () => {
    const error = (text: string) => {
      try {
        parseCStruct(text);
      } catch (e) {
        return (e as Error).message;
      }
      return undefined;
    };

    expect(error("struct s { int a : 3; };")).toContain("'int a : 3' is a bit-field");
    expect(error("struct s { union { int a; float b; } value; };")).toContain("a struct or union is declared inside it");
    expect(error("union u { int a; float b; };")).toBe("it is a union, which frooky can't decode");
    expect(error("struct s { char key[KEY_LEN]; };")).toContain("the length 'KEY_LEN' of the array 'key' is not a number");
    expect(error("struct __attribute__((packed)) s { char a; int b; };")).toContain("an attribute or a pragma");
    expect(error("struct s { x; };")).toContain("'x' is no field with a type and a name");
    expect(error("struct s { };")).toBe("it has no fields");
    expect(error("struct s;")).toContain("it has no '{ ... }'");
    expect(error("enum color { RED, GREEN };")).toContain("it is an enum");
    expect(error("struct s {\n#ifdef DEBUG\n int a;\n#endif\n int b; };")).toContain("a line of the preprocessor");
    expect(error("struct a { int x; }; struct b { int y; };")).toContain("more than one struct");
  });
});

describe("a struct of 'types' as C text", () => {
  const types: InputFrookyConfig["types"] = {
    coordinate_t: "int",
    "struct point": "struct point { coordinate_t x; coordinate_t y; };",
    "struct line": {
      fields: [
        ["struct point", "from"],
        ["struct point", "to"],
      ],
    },
    "struct broken": "struct broken { int flags : 3; };",
  };

  it("is decoded like one with 'fields', also in another struct and with a name of 'types'", () => {
    const kind = nativeHookKind({ build: () => ({ javaStackTrace: [], nativeStackTrace: [] }) }, "android");
    const hooks = [{ symbol: "draw", params: [["const struct line *", "line"] as [string, string]] }];
    const warnSpy = spyOn(logger, "warn");
    try {
      const [hook] = normalizeKindHooks(kind, { types, hookCollections: [{ module: "libapp.so", hooks }] }, DEFAULT_FROOKY_SETTINGS, "hooks.yaml");
      const memory = Memory.alloc(16);
      [1, -2, 3, 4].forEach((value, index) => memory.add(index * 4).writeS32(value));
      const decoder = resolveNamedTypes(NativeDecoderResolver).resolveDecoder({ ...hook.params![0], settings: DEFAULT_DECODER_SETTINGS });

      expect(decoder.decode(memory).value).toEqual({ from: { x: 1, y: -2 }, to: { x: 3, y: 4 } });
      expect(warnSpy.mock.calls.map(([message]) => String(message))).toEqual([
        "'struct broken' of 'types' is not used, so a pointer to it is shown as an address: 'int flags : 3' is a bit-field, which frooky can't decode: leave it out and give the next field an 'offset' in the 'fields' form",
      ]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("is parsed once per hook file, and types without C text stay as they are", () => {
    const plain = { GLfloat: "float" };

    expect(withParsedCStructs(plain)).toBe(plain);
    const withBroken = { "struct point": "{ int x; }", "struct broken": "struct broken;{" };
    const spy = spyOn(logger, "warn");
    try {
      expect(withParsedCStructs(withBroken)).toBe(withParsedCStructs(withBroken));
      expect(withParsedCStructs(withBroken)).toEqual({ "struct point": { fields: [["int", "x"]] } });
      expect(spy.mock.calls).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });
});
