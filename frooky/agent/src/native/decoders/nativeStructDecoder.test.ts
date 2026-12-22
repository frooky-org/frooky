import type { DecoderArgValues } from "../../shared/decoders/decoderArgs";
import { DEFAULT_DECODER_SETTINGS } from "../../shared/defaultValues";
import type { DecoderSettings } from "../../shared/frookySettings";
import type { InputTypeDefinitions } from "../../shared/inputParsing/inputStructTypes";
import { logger } from "../../shared/logger";
import { itWithCModule } from "../../shared/testSupport";
import type { NativeTypeContext } from "../nativeStructs";
import { structLayout } from "../nativeStructs";
import { NativeDecoderResolver } from "./nativeDecoderResolver";
import { resolveNamedTypes } from "./nativeTypeResolver";

const TYPES: InputTypeDefinitions = {
  "struct point": {
    fields: [
      ["int", "x"],
      ["int", "y"],
    ],
  },
  "struct buffer": {
    fields: [
      ["uint8_t", "kind"],
      ["const uint8_t *", "data", { slice: { length: "len" } }],
      ["uint32_t", "len"],
      ["char[8]", "tag"],
      ["struct point", "origin"],
      ["struct point *", "points", { slice: { length: "count" } }],
      ["uint16_t", "count"],
      ["double", "scale"],
      ["flags_t", "flags", { decoder: { bitmask: { READ: 1, WRITE: 2 } } }],
      ["struct buffer *", "next"],
    ],
  },
  flags_t: "unsigned int",
};

const C_SOURCE = `
#include <stdint.h>
struct point { int x; int y; };
struct buffer {
  uint8_t kind; const uint8_t *data; uint32_t len; char tag[8]; struct point origin;
  struct point *points; uint16_t count; double scale; unsigned int flags; struct buffer *next;
};
static const uint8_t bytes[4] = { 0xde, 0xad, 0xbe, 0xef };
static struct point points[2] = { { 1, -2 }, { 3, 4 } };
static struct buffer last = { 2, 0, 0, "end", { 0, 0 }, 0, 0, 0.5, 2, 0 };
static struct buffer first = { 1, bytes, 4, "frooky", { 7, -8 }, points, 2, 1.5, 3, &last };
static struct buffer *out = &first;
struct buffer *get_buffer(void) { return &first; }
struct buffer **get_out(void) { return &out; }
struct point *get_points(void) { return points; }
int buffer_size(void) { return sizeof(struct buffer); }
`;

function decoderOf(type: string, types: InputTypeDefinitions = TYPES, settings: Partial<DecoderSettings> = {}, context?: NativeTypeContext) {
  return resolveNamedTypes(NativeDecoderResolver, context).resolveDecoder({
    type,
    name: "value",
    types,
    settings: { ...DEFAULT_DECODER_SETTINGS, ...settings },
  });
}

function decode(type: string, value: NativePointer, args?: DecoderArgValues, settings: Partial<DecoderSettings> = {}): unknown {
  return decoderOf(type, TYPES, settings).decode(value, args).value;
}

describe("NativeStructDecoder", () => {
  const LAST = { kind: 2, data: null, len: 0, tag: "end", origin: { x: 0, y: 0 }, points: null, count: 0, scale: 0.5, flags: ["WRITE"], next: null };
  const FIRST = {
    kind: 1,
    data: "0xdeadbeef",
    len: 4,
    tag: "frooky",
    origin: { x: 7, y: -8 },
    points: [
      { x: 1, y: -2 },
      { x: 3, y: 4 },
    ],
    count: 2,
    scale: 1.5,
    flags: ["READ", "WRITE"],
    next: LAST,
  };

  const compile = () => {
    const module = new CModule(C_SOURCE);
    const call = (name: string) => new NativeFunction(module[name] as NativePointer, "pointer", [])();
    return { module, call };
  };

  itWithCModule("lays a struct out as the C compiler does, and decodes each field by its type and settings", () => {
    const { module, call } = compile();
    const size = new NativeFunction(module.buffer_size as NativePointer, "int", [])();

    expect(structLayout("struct buffer", TYPES["struct buffer"] as never, TYPES, {}).size).toBe(size);
    expect(decoderOf("struct buffer *").decode(call("get_buffer"))).toEqual({ type: "struct buffer *", name: "value", value: FIRST });
    expect(decode("const struct buffer *", call("get_buffer"))).toEqual(FIRST);
  });

  itWithCModule("follows a pointer to a pointer, and decodes an array of structs with a slice", () => {
    const { call } = compile();

    expect(decode("struct buffer **", call("get_out"))).toEqual(FIRST);
    expect(decode("struct point *", call("get_points"), { length: 2 })).toEqual([
      { x: 1, y: -2 },
      { x: 3, y: 4 },
    ]);
    expect(decode("struct point *", call("get_points"), { length: 1, offset: 1 })).toEqual([{ x: 3, y: 4 }]);
    expect(decode("struct point *", call("get_points"), { length: 2 }, { maxItems: 1 })).toEqual([{ x: 1, y: -2 }, "[truncated at 1]"]);
  });

  itWithCModule("stops at maxDepth", () => {
    const { call } = compile();
    const marker = "[max depth reached]";

    expect(decode("struct buffer *", call("get_buffer"), undefined, { maxDepth: 1 })).toEqual({
      ...FIRST,
      origin: marker,
      points: marker,
      next: marker,
    });
    expect(decode("struct buffer *", call("get_buffer"), undefined, { maxDepth: 0 })).toBe(marker);
  });

  it("decodes NULL as null, and unreadable memory as null with a warning", () => {
    const warnSpy = spyOn(logger, "warn");
    try {
      expect(decode("struct point *", NULL)).toBeNull();
      expect(warnSpy.mock.calls).toEqual([]);
      expect(decode("struct point *", ptr(8))).toBeNull();
      expect(String(warnSpy.mock.calls[0][0])).toContain("Unable to decode struct point * 'value' at 0x8");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("places a field at its 'offset', and takes 'size' for the elements of an array", () => {
    const types: InputTypeDefinitions = {
      "struct opaque": {
        size: 32,
        fields: [
          ["int", "id", { offset: 4 }],
          ["char *", "name", { offset: 16 }],
        ],
      },
    };
    const memory = Memory.alloc(64);
    const name = Memory.allocUtf8String("second");
    memory.add(4).writeS32(1);
    memory.add(36).writeS32(2);
    memory.add(48).writePointer(name);

    expect(decoderOf("struct opaque *", types).decode(memory, { length: 2 }).value).toEqual([
      { id: 1, name: null },
      { id: 2, name: "second" },
    ]);
  });

  it("cuts a char array at its first NUL or at its end, and at maxLength", () => {
    const types: InputTypeDefinitions = {
      name_t: {
        fields: [
          ["char[4]", "short"],
          ["char[8]", "long"],
        ],
      },
    };
    const memory = Memory.alloc(16);
    memory.writeByteArray([0x61, 0x62, 0x63, 0x64, 0x65, 0x66, 0x00, 0x67, 0x68, 0x69, 0x6a, 0x6b]);

    expect(decoderOf("name_t *", types).decode(memory).value).toEqual({ short: "abcd", long: "ef" });
    expect(decoderOf("name_t *", types, { maxLength: 2 }).decode(memory).value).toEqual({ short: "ab...", long: "ef" });
  });

  it("decodes a field it can't resolve as null, with one warning", () => {
    const types: InputTypeDefinitions = {
      "struct s": {
        fields: [
          ["int", "id", { decoder: "nope" as never }],
          ["int", "n"],
        ],
      },
    };
    const memory = Memory.alloc(8);
    memory.writeS32(1);
    memory.add(4).writeS32(2);
    const warnSpy = spyOn(logger, "warn");
    try {
      const decoder = decoderOf("struct s *", types);
      expect(decoder.decode(memory).value).toEqual({ id: null, n: 2 });
      expect(decoder.decode(memory).value).toEqual({ id: null, n: 2 });
      expect(warnSpy.mock.calls).toHaveLength(1);
      expect(String(warnSpy.mock.calls[0][0])).toContain("The field 'id' (int) of struct s * is not decoded");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("rejects a struct that frooky can't lay out, by the name of the field", () => {
    const error = (fields: [string, string, object?][]) => {
      try {
        decoderOf("struct s *", { "struct s": { fields: fields as never }, "struct t": { fields: [["struct s", "s"]] } });
      } catch (e) {
        return (e as Error).message;
      }
      return undefined;
    };

    expect(error([["struct s", "self"]])).toContain("'struct s' contains itself");
    expect(error([["struct t", "other"]])).toContain("'struct s' contains itself");
    expect(
      error([
        ["int", "a"],
        ["int", "a"],
      ]),
    ).toBe("'struct s' has two fields 'a'");
    expect(error([["wchar_x", "a"]])).toContain("frooky doesn't know the type 'wchar_x' of the field 'a' of 'struct s'");
    expect(error([["int[0]", "a"]])).toContain("array without elements");
    expect(error([["int[2][2]", "a"]])).toContain("array of arrays");
    expect(error([["int[]", "a"]])).toContain("array without a length");
    expect(error([["char *", "a", { slice: { length: "missing" } }]])).toContain(
      "'slice.length: missing' of the field 'a' of struct s * names no field of the struct",
    );
  });

  it("prefers a decoder of the parameter, and the struct of the hook file over one of the platform", () => {
    const context: NativeTypeContext = {
      knownStructs: { "struct point": { fields: [["long", "only"]] }, "struct sockaddr": { decoder: "sockaddr" } },
    };
    const memory = Memory.alloc(16);
    memory.writeS32(5);
    memory.add(4).writeS32(6);

    expect(decoderOf("struct point *", TYPES, {}, context).decode(memory).value).toEqual({ x: 5, y: 6 });
    expect(decoderOf("struct point *", {}, {}, context).decode(memory).value).toEqual({ only: "25769803781" });
    expect(decoderOf("struct point *", TYPES, { decoder: "hex", slice: { length: 4 } }, context).decoderName).not.toBe("NativeStructDecoder");
    expect(decoderOf("struct sockaddr *", {}, {}, context).decoderName).toBe(decoderOf("void *", {}, { decoder: "sockaddr" }).decoderName);
    expect(decoderOf("struct point *", {}).decoderName).not.toBe("NativeStructDecoder");
  });
});
