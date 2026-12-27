import { DEFAULT_BASE_DECODER_SETTINGS } from "../defaultValues";
import type { InputParamSettings } from "../input/inputSettings";
import { normalizeValueSettings } from "../input/inputSettings";
import type { DecoderChoice } from "../frookySettings";
import { logger } from "../logger";
import { truncateString } from "../utils";
import { BaseDecoderResolver } from "./baseDecoderResolver";
import type { CodeDecoder, Value } from "./codeDecoder";
import type { Decodable } from "./decodable";
import type { Member, SettingsByType, TypeEntry } from "./decoderTypes";
import { Placeholder } from "./decoderTypes";

// A small language: numbers, texts, bytes, lists of any values, and objects of a class.
class Thing {
  constructor(
    readonly className: string,
    readonly fields: Record<string, unknown>,
  ) {}
}

function typeOf(value: unknown): string {
  if (value instanceof Thing) return value.className;
  if (value instanceof Uint8Array) return "bytes";
  return Array.isArray(value) ? "list" : typeof value === "number" ? "int" : "text";
}

const RULES: Record<string, TypeEntry<any>> = {
  int: { decoder: "number", number: (value) => value },
  text: { decoder: "string", text: (value, limit) => truncateString(value, limit) },
  bytes: { decoder: "bytes", bytes: (value, limit) => [value.subarray(0, limit), value.length > limit] },
  list: {
    decoder: "elements",
    list: (value, limit, visit) => {
      for (const element of value.slice(0, limit)) visit(element);
      return value.length > limit;
    },
  },
};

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
    return declared === "int" ? undefined : typeOf;
  }
  typeNames(type: string): string[] {
    return [type];
  }
  settingsOf(type: string): TypeEntry<any> | undefined {
    return this.known[type];
  }
  ruleFor(type: string): TypeEntry<any> {
    return RULES[type] ?? { decoder: "fields", reference: (value) => `a ${value.className}` };
  }
  fields(type: string): Member<any>[] {
    const names = { Route: ["name", "points", "length", "data", "next", "late"], Point: ["x", "y"] }[type] ?? [];
    return names.map((name) => ({
      name,
      type: ["x", "y", "length"].includes(name) ? "int" : "any",
      read: ({ fields }) => (name === "late" ? new Placeholder("[not loaded yet]") : (fields[name] ?? null)),
    }));
  }
  override methods(type: string): Member<any>[] {
    return type === "Route" ? [{ name: "getTitle", type: "any", read: ({ fields }) => `Route ${fields.name}` }] : [];
  }
}

const point = (x: number, y: number) => new Thing("Point", { x, y });
const route = (fields: Record<string, unknown> = {}) =>
  new Thing("Route", { name: "To work", length: 12, points: [point(1, 2), point(3, 4), point(5, 6)], data: new Uint8Array([1, 2, 3]), ...fields });

type TestSettings = InputParamSettings<DecoderChoice> & { types?: SettingsByType; known?: SettingsByType };

function valueOf(decode: CodeDecoder["decode"], value: unknown = route(), { types, known = {}, ...settings }: TestSettings = {}): any {
  const decodable = {
    type: typeOf(value),
    settingsByType: types,
    settings: normalizeValueSettings({ ...settings, decoder: { test: { decode } } }, DEFAULT_BASE_DECODER_SETTINGS),
  };
  return new TestDecoderResolver(decodable, known).resolveDecoder().decode(value).value;
}

describe("a decoder with code", () => {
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
    it("gets numbers and null as they are, and everything else as a value", () => {
      const length = (value: Value) => value.field("length") / 2;
      expect(valueOf(length)).toBe(6);
      expect(valueOf((value: Value) => value.field("next") === null)).toBe(true);
      expect(valueOf((value: Value) => value.field("next")?.field("name") ?? "the last one")).toBe("the last one");
      expect(valueOf((value: Value) => value.field("next").field("name").text(), route({ next: route({ name: "Home" }) }))).toBe("Home");
      expect(valueOf((seconds: number) => new Date(seconds * 1000).toISOString(), 60)).toBe("1970-01-01T00:01:00.000Z");
    });

    it("reads the text of a text and of bytes, also in a template", () => {
      expect(valueOf((value: Value) => value.call("getTitle").text().toUpperCase())).toBe("ROUTE TO WORK");
      expect(valueOf((value: Value) => `${value.field("name")}!`)).toBe("To work!");
      expect(valueOf((value: Value) => value.text().split(".")[1], new Uint8Array([0x61, 0x2e, 0x62]))).toBe("b");
      expect(valueOf((value: Value) => value.field("late"))).toBe("[not loaded yet]");
    });

    it("can't read a value later, whose reference can be freed", () => {
      const kept: Value[] = [];
      valueOf((value: Value) => {
        kept.push(value, value.field("name"));
        value.field("points").items((element: Value) => kept.push(element));
        expect(() => kept[2].field("x")).toThrow("a value can only be read while decode() runs");
        return 1;
      });

      for (const read of [() => kept[0].field("name"), () => kept[1].text(), () => kept[1].handle, () => kept[0].wrap("int", 1)]) {
        expect(read).toThrow("a value can only be read while decode() runs");
      }
    });
  });

  describe("what it returns", () => {
    it("can have values of the app in it, which are shown as always", () => {
      const inner = { name: { type: "text", value: "To work" }, points: { type: "list", value: [{ type: "Point", value: { x: 1, y: 2 } }] } };
      const decode = (value: Value) => ({ name: value.field("name"), points: value.field("points") });
      const oneStop = route({ points: [point(1, 2)] });

      expect(valueOf(decode, oneStop)).toEqual(inner);
      const types: SettingsByType = { text: { maxLength: 2 }, Point: { decoder: { fields: ["y"] } } };
      expect(valueOf(decode, oneStop, { types })).toEqual({
        name: { type: "text", value: "To..." },
        points: { type: "list", value: [{ type: "Point", value: { y: 2 } }] },
      });
      expect(valueOf((value: Value) => value.field("points"), oneStop)).toEqual([{ type: "Point", value: { x: 1, y: 2 } }]);
    });

    it("shows bytes as `byteFormat` says, and large integers exactly", () => {
      const decode = (value: Value) => ({ data: value.field("data").bytes(), id: 2n ** 60n, small: int64(5), at: ptr(16) });
      expect(valueOf(decode)).toEqual({ data: "0x010203", id: "1152921504606846976", small: 5, at: "0x10" });
      expect(valueOf(() => new Uint8Array([0x68, 0x69]))).toBe("hi");
      expect(valueOf(() => new Uint8Array([0x68, 0x69]), route(), { byteFormat: "hex" })).toBe("0x6869");
    });

    it("leaves the value to the next decoder if it returns undefined or the value itself", () => {
      expect(valueOf(() => undefined)).toMatchObject(DEFAULT);
      expect(valueOf((value: Value) => value)).toMatchObject(DEFAULT);
      expect(warnings()).toEqual([]);
    });

    it("leaves it to the next decoder with a warning if it throws or returns what an event can't show", () => {
      const inIt = (returned: (value: Value) => unknown) => {
        warnSpy.mockClear();
        expect(valueOf(returned)).toMatchObject(DEFAULT);
        return warnings();
      };
      expect(inIt((value) => value.field("nam"))).toEqual([
        "Decoder 'test' failed on Route: Error: Route has no field 'nam', only name, points, length, data, next, late",
      ]);
      expect(inIt((value) => value.call("getName"))).toEqual([
        "Decoder 'test' failed on Route: Error: Route has no method 'getName' without arguments, only getTitle",
      ]);
      expect(inIt((value) => value.field("points").text())).toEqual(["Decoder 'test' failed on Route: Error: list has no text and no bytes"]);
      expect(inIt((value) => value.field("name").items(String))).toEqual(["Decoder 'test' failed on Route: Error: text has no elements"]);
      expect(inIt(async () => 1)).toEqual(["Decoder 'test' failed on Route: Error: decode() returned a Promise"]);
      expect(inIt((value) => ({ name: value.text }))).toEqual(["Decoder 'test' failed on Route: Error: decode() returned a function"]);
      expect(inIt((value) => ({ value }))[0]).toMatch(/: the value itself can't be a part of what decode\(\) returns/);
    });
  });

  describe("the limits", () => {
    it("cuts what it reads at the limits of the hook file, and says so", () => {
      const decode = (value: Value) => ({
        name: value.field("name").text(),
        data: value.field("data").bytes(),
        points: value.field("points").items((element: Value) => `${element.field("x")}, ${element.field("y")}`),
      });

      expect(valueOf(decode)).toEqual({ name: "To work", data: "0x010203", points: ["1, 2", "3, 4", "5, 6"] });
      expect(valueOf(decode, route(), { maxLength: 2, maxItems: 1 })).toEqual({
        name: "To...",
        data: "0x0102...",
        points: ["1, 2", "[truncated at 1]"],
      });
      const text = new Uint8Array([0x61, 0x62, 0x63]);
      expect(valueOf((value: Value) => value.text(), text, { maxLength: 2 })).toBe("ab...");
      expect(valueOf((value: Value) => `${value}`, text, { maxLength: 2 })).toBe("ab...");
    });

    it("doesn't cut what it builds", () => {
      expect(valueOf(() => ["a long text", "b", "c"], route(), { maxLength: 2, maxItems: 1 })).toEqual(["a long text", "b", "c"]);
    });

    it("reads all if it asks for it, but not more than maxBytesRead", () => {
      const decode = (value: Value) => [value.field("name").allText().length, value.field("data").allBytes().length];
      expect(valueOf(decode, route(), { maxLength: 1 })).toEqual([7, 3]);
      expect(valueOf((value: Value) => value.field("name").allText(), route(), { maxBytesRead: 6 })).toMatchObject(DEFAULT);
      expect(valueOf((value: Value) => value.field("data").allBytes(), route(), { maxBytesRead: 2 })).toMatchObject(DEFAULT);
      expect(warnings()).toEqual([
        "Decoder 'test' failed on Route: Error: it has more than 6 characters, the limit of 'maxBytesRead'",
        "Decoder 'test' failed on Route: Error: it has more than 2 bytes, the limit of 'maxBytesRead'",
      ]);
    });

    it("replaces what is too deep, also what it builds", () => {
      const decode = (value: Value) => ({ points: value.field("points").items((element: Value) => ({ x: element.field("x") })), own: { a: [1] } });
      const oneStop = route({ points: [point(1, 2)] });

      expect(valueOf(decode, oneStop, { maxDepth: 3 })).toEqual({ points: [{ x: 1 }], own: { a: [1] } });
      expect(valueOf(decode, oneStop, { maxDepth: 2 })).toEqual({ points: ["[max depth reached]"], own: { a: "[max depth reached]" } });
      expect(valueOf(decode, oneStop, { maxDepth: 1 })).toEqual({ points: "[max depth reached]", own: "[max depth reached]" });
      expect(valueOf((value: Value) => ({ next: value.field("next") }), route({ next: route() }), { maxDepth: 1 })).toEqual({
        next: { type: "Route", value: "[max depth reached]" },
      });
    });

    it("passes them on to the values in what it returns", () => {
      const decode = (value: Value) => ({ name: value.field("name"), data: value.field("data"), points: value.field("points") });

      expect(valueOf(decode, route(), { maxLength: 2, maxItems: 1, byteFormat: "hex" })).toMatchObject({
        name: { value: "To..." },
        data: { value: "0x0102..." },
        points: { value: [{ type: "Point" }, "[truncated at 1]"] },
      });
    });

    it("shows the elements of a list right away, with null as it is", () => {
      const points = [point(1, 2), null, 7];
      const decode = (value: Value) => value.field("points").items((element: any) => (typeof element === "number" ? element + 1 : { at: element }));

      expect(valueOf(decode, route({ points }))).toEqual([{ at: { type: "Point", value: { x: 1, y: 2 } } }, null, 8]);
    });
  });

  it("is chosen by an entry of the registry like every other decoder, also for the values in a value", () => {
    const known = { Point: { decoder: { point: { decode: (value: Value) => `${value.field("x")}|${value.field("y")}` } } } };

    expect(valueOf((value: Value) => value.field("points"), route(), { known, maxItems: 1 })).toEqual([
      { type: "Point", value: "1|2" },
      "[truncated at 1]",
    ]);
  });
});
