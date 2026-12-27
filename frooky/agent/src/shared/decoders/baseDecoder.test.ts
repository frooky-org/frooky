import { DEFAULT_BASE_DECODER_SETTINGS } from "../defaultValues";
import type { InputParamSettings } from "../input/inputSettings";
import { normalizeValueSettings } from "../input/inputSettings";
import type { DecoderChoice } from "../frookySettings";
import { logger } from "../logger";
import { cutText } from "../utils";
import { BaseDecoder } from "./baseDecoder";
import { BaseDecoderResolver } from "./framework/baseDecoderResolver";
import type { Decodable } from "./framework/decodable";
import { readersIn, settingsIn, withDecoders } from "./framework/decoderChoice";
import type { DecodeSettings, DecoderClass, Member, SettingsByType, TypeRule } from "./framework/decoderTypes";
import { Placeholder } from "./framework/decoderTypes";
import { BaseValueConverter } from "./framework/valueConverter";

// A small language: numbers, texts, bytes, lists and maps of any values, and objects of a class.
class Thing {
  constructor(
    readonly className: string,
    readonly fields: Record<string, unknown>,
  ) {}
}

function typeOf(value: unknown): string {
  if (value instanceof Thing) return value.className;
  if (value instanceof Uint8Array) return "bytes";
  if (value instanceof Map) return "map";
  return Array.isArray(value) ? "list" : typeof value === "number" ? "int" : "text";
}

const RULES: Record<string, TypeRule<any>> = {
  int: { decoder: "primitive", number: (value) => value },
  text: { decoder: "string", text: (value, limit) => cutText(value, limit) },
  bytes: { decoder: "bytes", bytes: (value, limit) => [value.subarray(0, limit), value.length > limit] },
  list: {
    decoder: "elements",
    list: (value, limit, visit) => {
      for (const element of value.slice(0, limit)) visit(element);
      return value.length > limit;
    },
  },
  map: {
    decoder: "elements",
    map: (value, limit, visit) => {
      for (const [key, element] of [...value].slice(0, limit)) visit(key, element, undefined, "text");
      return value.size > limit;
    },
  },
};
const ruleFor = (type: string): TypeRule<any> => RULES[type] ?? { decoder: "fields", reference: (value) => `a ${value.className}` };

class TestValueConverter extends BaseValueConverter<any> {
  constructor(type: string) {
    super(type, ruleFor(type));
  }

  fields(): Member<any>[] {
    const names = { Route: ["name", "points", "length", "data", "next", "late"], Point: ["x", "y"] }[this.type] ?? [];
    return names.map((name) => ({
      name,
      type: ["x", "y", "length"].includes(name) ? "int" : "any",
      read: ({ fields }) => (name === "late" ? new Placeholder("[not loaded yet]") : (fields[name] ?? null)),
    }));
  }
  override methods(): Member<any>[] {
    return this.type === "Route" ? [{ name: "getTitle", type: "any", read: ({ fields }) => `Route ${fields.name}` }] : [];
  }
}

class TestDecoderResolver extends BaseDecoderResolver<any> {
  constructor(
    decodable: Decodable,
    private readonly known: SettingsByType,
  ) {
    super(decodable);
  }

  protected copyWith(decodable: Decodable): TestDecoderResolver {
    return new TestDecoderResolver(decodable, this.known);
  }
  isNull(value: any): boolean {
    return value === null;
  }
  runtimeType(declared: string | undefined): ((value: any) => string) | undefined {
    return declared === "int" || declared === "text" ? undefined : typeOf;
  }
  typeNames(type: string): string[] {
    return [type];
  }
  settingsOf(type: string): SettingsByType[string] | undefined {
    return this.known[type];
  }
  protected ruleFor(type: string): TypeRule<any> {
    return ruleFor(type);
  }
  converterOf(type: string): TestValueConverter {
    return new TestValueConverter(type);
  }
  override objectOfBridge(value: object): { value: any } | undefined {
    return value instanceof Thing || value instanceof Map ? { value } : undefined;
  }
}

const point = (x: number, y: number) => new Thing("Point", { x, y });
const route = (fields: Record<string, unknown> = {}) =>
  new Thing("Route", { name: "To work", length: 12, points: [point(1, 2), point(3, 4), point(5, 6)], data: new Uint8Array([1, 2, 3]), ...fields });

type TestSettings = InputParamSettings<DecoderChoice> & { types?: SettingsByType; known?: SettingsByType };

function valueOf(decoder: DecoderClass, value: unknown = route(), { types, known = {}, ...settings }: TestSettings = {}): any {
  const decodable = {
    type: typeOf(value),
    settingsByType: types,
    settings: normalizeValueSettings({ ...settings, decoder }, DEFAULT_BASE_DECODER_SETTINGS),
  };
  return new TestDecoderResolver(decodable, known).resolveDecoder().decode(value).value;
}

// `decode` calls the functions of BaseDecoder on its first argument, which a decoder calls on `this`.
function decoderWith(decode: (decoder: any, value: any, settings: DecodeSettings) => unknown): DecoderClass {
  return class TestDecoder extends BaseDecoder {
    static override readonly decoderName = "test";
    decode(value: unknown, settings: DecodeSettings): unknown {
      return decode(this, value, settings);
    }
  };
}

describe("a decoder", () => {
  let warnSpy: Mock;
  beforeEach(() => {
    warnSpy = spyOn(logger, "warn");
  });
  afterEach(() => {
    warnSpy.mockRestore();
  });
  const warnings = () => warnSpy.mock.calls.map(([message]) => String(message));

  const DEFAULT = { name: { type: "text", value: "To work" }, length: 12 };

  describe("what it reads", () => {
    it("gets the raw value", () => {
      expect(valueOf(decoderWith((_, { fields }) => fields.length / 2))).toBe(6);
      expect(
        valueOf(
          decoderWith((_, seconds) => new Date(seconds * 1000).toISOString()),
          60,
        ),
      ).toBe("1970-01-01T00:01:00.000Z");
    });

    it("gets the text and the bytes up to maxLength, and whether there is more", () => {
      const text = decoderWith((decoder, value, settings) => decoder.toText(value, settings).join());
      expect(valueOf(text, "frooky")).toBe("frooky,false");
      expect(valueOf(text, "frooky", { maxLength: 3 })).toBe("fro,true");
      expect(valueOf(text, new Uint8Array([0x68, 0x69, 0x21]), { maxLength: 2 })).toBe("hi,true");

      const bytes = decoderWith((decoder, value, settings) => decoder.toBytes(value, { ...settings, maxLength: 2 }));
      expect(valueOf(bytes, new Uint8Array([1, 2, 3]))).toEqual(["0x0102", true]);
    });

    it("gets the fields and what methods return: numbers and null as they are, and everything else to read or to return", () => {
      const read = decoderWith((decoder, value, settings) => {
        const { name, length, next, late } = decoder.toFields(value);
        const { getTitle } = decoder.callMethods(value, "getTitle");
        return {
          name,
          upper: decoder.toText(name, settings)[0].toUpperCase(),
          half: length / 2,
          next,
          late,
          title: decoder.toText(getTitle, settings)[0],
        };
      });

      expect(valueOf(read)).toEqual({
        name: { type: "text", value: "To work" },
        upper: "TO WORK",
        half: 6,
        next: null,
        late: "[not loaded yet]",
        title: "Route To work",
      });
      expect(valueOf(decoderWith((decoder, value) => Object.keys(decoder.toFields(value, "length"))))).toEqual(["length"]);
    });

    it("reads a value in a value like the outer one", () => {
      const read = decoderWith((decoder, value) => decoder.toFields(decoder.toFields(value).next).length + 1);
      expect(valueOf(read, route({ next: route({ length: 3 }) }))).toBe(4);
    });

    it("gets each element of a list or a map while it is read, up to maxItems", () => {
      const read = decoderWith((decoder, value, settings) => {
        const shown: unknown[] = [];
        const hasMore = decoder.toList(value, settings, (element: any) =>
          shown.push(typeof element === "number" ? element + 1 : decoder.decodeInner(element)),
        );
        return [...shown, hasMore];
      });
      expect(valueOf(read, [1, "a", null])).toEqual([2, { type: "text", value: "a" }, null, false]);
      expect(valueOf(read, [1, "a"], { maxItems: 1 })).toEqual([2, true]);

      const entries = decoderWith((decoder, value, settings) => {
        const shown: Record<string, unknown> = {};
        decoder.toMap(value, settings, (key: unknown, element: unknown) => (shown[decoder.toText(key, settings)[0]] = decoder.decodeInner(element)));
        return shown;
      });
      expect(valueOf(entries, new Map<string, unknown>([["a", 1], ["b", point(1, 2)]]))).toEqual({ a: 1, b: { type: "Point", value: { x: 1, y: 2 } } }); // prettier-ignore
    });

    it("can't read an element later, whose reference can be freed", () => {
      const keep = decoderWith((decoder, value, settings) => {
        const kept: unknown[] = [];
        decoder.toList(value, settings, (element: unknown) => kept.push(element));
        return kept;
      });
      expect(valueOf(keep, ["a"])).toEqual([{ type: "text", value: "a" }]);
      const keepField = decoderWith((decoder, value, settings) => {
        const kept: unknown[] = [];
        decoder.toList(value, settings, (element: unknown) => kept.push(decoder.toFields(element).name));
        return kept;
      });
      expect(valueOf(keepField, [route()], { maxDepth: 3 })).toMatchObject([{ type: "Route" }]);
      expect(warnings()[0]).toMatch(/an element of a list or a map can only be read in the function that gets it/);
    });
  });

  describe("what it returns", () => {
    it("can have values of the app and bytes in it, which are decoded as always", () => {
      const decode = decoderWith((decoder, value) => ({ ...decoder.toFields(value, "name", "points"), at: point(7, 8) }));
      const oneStop = route({ points: [point(1, 2)] });

      expect(valueOf(decode, oneStop)).toEqual({
        name: { type: "text", value: "To work" },
        points: { type: "list", value: [{ type: "Point", value: { x: 1, y: 2 } }] },
        at: { type: "Point", value: { x: 7, y: 8 } },
      });
      const types: SettingsByType = { text: { maxLength: 2 }, Point: { decoder: { fields: ["y"] } } };
      expect(valueOf(decode, oneStop, { types })).toMatchObject({ name: { value: "To..." }, at: { value: { y: 8 } } });
    });

    it("shows bytes as `byteFormat` says, and large integers exactly", () => {
      const decode = decoderWith(() => ({ data: new Uint8Array([0x68, 0x69]), id: 2n ** 60n, small: int64(5), at: ptr(16) }));
      expect(valueOf(decode)).toEqual({ data: "hi", id: "1152921504606846976", small: 5, at: "0x10" });
      expect(valueOf(decode, route(), { byteFormat: "hex" }).data).toBe("0x6869");
    });

    it("shows NULL as null", () => {
      expect(valueOf(decoderWith(() => ({ callback: NULL })))).toEqual({ callback: null });
    });

    it("leaves the value to the next decoder if it is the value itself", () => {
      expect(valueOf(decoderWith((_, value) => value))).toMatchObject(DEFAULT);
    });

    it("ends if values decode each other", () => {
      const first = route();
      const second = route({ next: first });
      first.fields.next = second;
      class RouteDecoder extends BaseDecoder {
        static override readonly types = ["Route"];
        decode({ fields }: Thing): unknown {
          return { next: this.decodeInner(fields.next) };
        }
      }
      const known = withDecoders({}, { RouteDecoder });
      const decoded = JSON.stringify(valueOf(RouteDecoder, first, { known, maxDepth: 3 }));
      expect(decoded.match(/"next"/g)).toHaveLength(3);
      expect(decoded).toContain("[max depth reached]");
    });

    it("can be a value of a type that it names", () => {
      expect(
        valueOf(
          decoderWith((decoder) => ({ name: decoder.decodeAs("text", "a long name") })),
          route(),
          { maxLength: 6 },
        ),
      ).toEqual({ name: "a long..." });
    });

    it("leaves the value to the next decoder if it is undefined", () => {
      expect(valueOf(decoderWith(() => undefined))).toMatchObject(DEFAULT);
      expect(warnings()).toEqual([]);
    });

    it("leaves it to the next decoder with a warning if it throws or returns what an event can't show", () => {
      const inIt = (decode: Parameters<typeof decoderWith>[0]) => {
        warnSpy.mockClear();
        expect(valueOf(decoderWith(decode))).toMatchObject(DEFAULT);
        return warnings();
      };
      expect(inIt((decoder, value) => decoder.toFields(value, "nam"))).toEqual([
        "Decoder 'test' failed on Route: Error: Route has no field 'nam', only name, points, length, data, next, late",
      ]);
      expect(inIt((decoder, value) => decoder.callMethods(value, "getName"))).toEqual([
        "Decoder 'test' failed on Route: Error: Route has no method 'getName' without arguments, only getTitle",
      ]);
      expect(inIt((decoder, value, settings) => decoder.toText(value, settings))).toEqual([
        "Decoder 'test' failed on Route: Error: Route has no text and no bytes",
      ]);
      expect(inIt(async () => 1)).toEqual(["Decoder 'test' failed on Route: Error: decode() returned a Promise"]);
      expect(inIt((decoder) => ({ name: decoder.toText }))).toEqual(["Decoder 'test' failed on Route: Error: decode() returned a function"]);
    });

    it("is replaced where it is too deep", () => {
      const decode = decoderWith((decoder, value) => ({ points: decoder.toFields(value).points, own: { a: [1] } }));
      const oneStop = route({ points: [point(1, 2)] });

      expect(valueOf(decode, oneStop, { maxDepth: 2 })).toMatchObject({ own: { a: "[max depth reached]" } });
      expect(valueOf(decode, oneStop, { maxDepth: 1 })).toEqual({
        points: { type: "list", value: "[max depth reached]" },
        own: "[max depth reached]",
      });
    });
  });

  it("checks its settings when it is created, and the next one is used", () => {
    class PickyDecoder extends BaseDecoder {
      static override readonly decoderName = "picky";
      constructor(context: BaseDecoder["context"]) {
        super(context);
        throw new Error("it needs a number");
      }
      decode(): unknown {
        return 1;
      }
    }
    expect(valueOf(PickyDecoder)).toMatchObject(DEFAULT);
    expect(warnings()).toEqual(["Decoder 'picky' doesn't fit Route: Error: it needs a number"]);
  });

  describe("static types", () => {
    class PointDecoder extends BaseDecoder {
      static override readonly types = ["Point"];
      decode({ fields }: Thing): string {
        return `${String(fields.x)}|${String(fields.y)}`;
      }
    }

    it("are the types that it decodes, also inside other values", () => {
      const known = withDecoders({}, { PointDecoder });
      expect(
        valueOf(
          decoderWith((decoder, value) => decoder.toFields(value).points),
          route(),
          { known, maxItems: 1 },
        ),
      ).toEqual([{ type: "Point", value: "1|2" }, "[truncated at 1]"]);
    });

    it("are written without a star and with a dot for a nested class", () => {
      for (const type of ["struct point *", "com.example.Outer$Inner"]) {
        class WrongDecoder extends PointDecoder {
          static override readonly types = [type];
        }
        expect(() => withDecoders({}, { WrongDecoder })).toThrow("WrongDecoder needs the name of its type without '*'");
      }
    });

    it("are only in one decoder or in the registry", () => {
      expect(() => withDecoders({ Point: { decoder: "fields" } }, { PointDecoder })).toThrow(
        "frooky has two decoders for Point: PointDecoder and fields",
      );
      class OtherDecoder extends PointDecoder {}
      expect(() => withDecoders({}, { PointDecoder, OtherDecoder })).toThrow("frooky has two decoders for Point: OtherDecoder and PointDecoder");
    });

    it("can have an entry in the registry that says how a value is read", () => {
      const text = () => ["1|2", false] as [string, boolean];
      const known = withDecoders({ Point: { text, maxLength: 5 } }, { PointDecoder });

      expect(settingsIn(known.Point)).toEqual({ decoder: PointDecoder, maxLength: 5 });
      expect(readersIn(known.Point)).toEqual({ text });
      expect(readersIn({ decoder: "fields" })).toBeUndefined();
    });
  });
});
