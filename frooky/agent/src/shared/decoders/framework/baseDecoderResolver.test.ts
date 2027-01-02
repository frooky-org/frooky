import { DEFAULT_BASE_DECODER_SETTINGS } from "../../defaultValues";
import type { DecoderChoice } from "../../frookySettings";
import type { InputParamSettings } from "../../input/inputSettings";
import { normalizeValueSettings } from "../../input/inputSettings";
import { logger } from "../../logger";
import { BaseDecoderResolver } from "./baseDecoderResolver";
import type { Decodable } from "./decodable";
import { ObjectId } from "./decodedValue";
import { BaseDecoder } from "../baseDecoder";
import { sliceBounds } from "./decoderArgs";
import { MapDecoder } from "../elementsDecoder";
import { decodeWithItemBudget, HIGHEST_LIMITS, MAX_ITEMS_PER_VALUE } from "./expansionLimit";
import type { DecodeSettings, Member, SettingsByType, SettingsOrigin, TypeRule } from "./decoderTypes";
import { BaseValueConverter } from "./valueConverter";

// A small language: numbers, texts, lists and maps of any values, `int[]`, options, and objects of classes that extend each
// other.
class Thing {
  constructor(
    readonly className: string,
    readonly fields: Record<string, unknown>,
  ) {}
}

// Its name alone, or with a number.
class Option {
  constructor(
    readonly name: string,
    readonly number?: number,
  ) {}
}

const SUPERCLASSES: Record<string, string> = { Puppy: "Dog", Dog: "Animal", Cat: "Animal" };
const PRIMITIVES = ["int", "text", "int[]", "option"];

function typeOf(value: unknown): string {
  if (value instanceof Thing) return value.className;
  if (value instanceof Map) return "map";
  if (value instanceof Option) return "option";
  return Array.isArray(value) ? "list" : typeof value === "number" ? "int" : "text";
}

class OptionDecoder extends BaseDecoder {
  private readonly entries = new MapDecoder(this.context);

  decode(value: unknown, settings: DecodeSettings): unknown {
    return this.converter.toText(value, settings)?.[0] ?? this.entries.decode(value, settings);
  }
}

function ruleFor(type: string): TypeRule<any> {
  if (type === "int") return { decoder: "primitive", number: (value) => value, bits: (value) => uint64(value), bitCount: 64 };
  if (type === "text") return { decoder: "string", text: (value, limit) => [value.slice(0, limit), false], reference: () => "a text" };
  if (type === "list" || type === "int[]") {
    return {
      decoder: "elements",
      elementType: type === "int[]" ? "int" : undefined,
      list: (value, limit, visit, slice) => {
        const { start, end } = sliceBounds(slice, value.length);
        for (const element of value.slice(start, Math.min(end, start + limit))) visit(element, type === "int[]" ? "int" : undefined);
        return end - start > limit;
      },
    };
  }
  if (type === "map") {
    return {
      decoder: "elements",
      map: (value, _limit, visit) => {
        for (const [key, element] of value) visit(key, element, undefined, key instanceof Option ? "option" : undefined);
        return false;
      },
    };
  }
  if (type === "option") {
    return {
      decoder: OptionDecoder,
      text: ({ name, number }) => (number === undefined ? [name, false] : undefined),
      map: ({ name, number }, _limit, visit) => (number === undefined ? undefined : (visit(name, number, "int"), false)),
    };
  }
  return { decoder: "reference", reference: (value) => `a ${value.className}`, identity: (value) => new ObjectId(`a ${value.className}`, "0x1") };
}

const FIELDS: Record<string, string[]> = { Dog: ["name", "age", "owner"], Puppy: ["name", "age", "owner"], Broken: ["broken"], Sly: ["__proto__"] };
const fieldsOf = (type: string): string[] => FIELDS[type] ?? [];

class ShoutDecoder extends BaseDecoder {
  static override readonly decoderName = "shout";

  override fits(): boolean {
    return this.converter.can("text");
  }
  decode(value: unknown, settings: DecodeSettings): string {
    return `${this.toText(value, settings)[0].toUpperCase()}!`;
  }
}

class FailingDecoder extends BaseDecoder {
  static override readonly decoderName = "failing";

  decode(): unknown {
    throw new Error("it always fails");
  }
}

class TestValueConverter extends BaseValueConverter<any> {
  constructor(type: string) {
    super(type, ruleFor(type));
  }

  fields(): Member<any>[] {
    return fieldsOf(this.type).map((name) => ({
      name,
      type: name === "age" ? "int" : "any",
      read: ({ fields }) => {
        if (name === "broken") throw new Error("it can't be read");
        return fields[name];
      },
    }));
  }
  override methods(): Member<any>[] {
    return ["Animal", "Puppy"].includes(this.type) ? [{ name: "speak", type: "text", label: "voice", read: ({ fields }) => fields.voice }] : [];
  }
}

class TestDecoderResolver extends BaseDecoderResolver<any> {
  protected override readonly decoders = { ShoutDecoder, FailingDecoder };

  constructor(
    decodable: Decodable,
    private readonly known: SettingsByType = {},
  ) {
    super(decodable);
  }

  protected copyWith(decodable: Decodable): TestDecoderResolver {
    return new TestDecoderResolver(decodable, this.known);
  }
  isNull(value: any): boolean {
    return value === null || value === undefined;
  }
  runtimeType(declared: string | undefined): ((value: any) => string) | undefined {
    return declared !== undefined && PRIMITIVES.includes(declared) ? undefined : typeOf;
  }
  typeNames(type: string): string[] {
    const names = [type];
    for (let name = SUPERCLASSES[type]; name; name = SUPERCLASSES[name]) names.push(name);
    return names;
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
  override runsAppCode(type: string, declaredBy: string): boolean {
    return type === "Puppy" && declaredBy !== "Dog";
  }
  override isSliceable(type: string): boolean {
    return type === "int[]";
  }
}

type Settings = InputParamSettings<DecoderChoice> & { name?: string; origin?: SettingsOrigin; types?: SettingsByType; known?: SettingsByType };

function decoderOf(type: string, { name, origin, types, known = {}, ...settings }: Settings = {}) {
  const decodable = { type, name, origin, settingsByType: types, settings: normalizeValueSettings(settings, DEFAULT_BASE_DECODER_SETTINGS) };
  return new TestDecoderResolver(decodable, known).resolveDecoder();
}

const valueOf = (type: string, value: unknown, settings?: Settings) => decoderOf(type, settings).decode(value).value;

const rex = new Thing("Dog", { name: "Rex", age: 3, owner: null, voice: "woof" });
const REX = { name: { type: "text", value: "Rex" }, age: 3 };
const bit = new Thing("Puppy", { name: "Bit", age: 1, owner: rex, voice: "yip" });

describe("the decoder of a value", () => {
  let messages: string[];
  let spies: Mock[];

  beforeEach(() => {
    messages = [];
    spies = (["warn", "info"] as const).map((level) => {
      const spy = spyOn(logger, level);
      spy.mockImplementation((message: string) => void messages.push(`${level}: ${message}`));
      return spy;
    });
  });

  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
  });

  const warnings = () => messages.filter((message) => message.startsWith("warn: ")).map((message) => message.slice(6));

  describe("of all fields of an object", () => {
    const nobody = new Thing("Dog", { name: null, age: null, owner: null, voice: "" });
    const known = { Dog: { decoder: "fields" as const } };

    it("leaves out those without a value, unless the hook file asks for them", () => {
      expect(valueOf("Dog", rex, { known })).toEqual(REX);
      expect(valueOf("Dog", rex, { decoder: "fields" })).toEqual({ ...REX, owner: null });
    });

    it("shows its reference if none has a value", () => {
      expect(valueOf("Dog", nobody, { known })).toBe("a Dog");
    });
  });

  describe("of the fields that are named", () => {
    const nobody = new Thing("Dog", { name: null, age: null, owner: null, voice: null });
    const some: SettingsByType = { Dog: { decoder: { fields: ["age", "owner"] } } };

    it("leaves out those without a value in the registry, but not in a hook file", () => {
      expect(valueOf("Dog", rex, { known: some })).toEqual({ age: 3 });
      expect(valueOf("Dog", rex, { types: some })).toEqual({ age: 3, owner: null });
      expect(valueOf("Dog", rex, some.Dog)).toEqual({ age: 3, owner: null });
    });

    it("shows an empty object if none has a value", () => {
      expect(valueOf("Dog", nobody, { known: some })).toEqual({});
    });

    it("keeps what a method returns, also without a value", () => {
      expect(valueOf("Dog", nobody, { known: { Animal: { decoder: { call: ["speak"] } } } })).toEqual({ voice: null });
    });
  });

  describe("is the one of", () => {
    const fields = (...names: string[]) => ({ decoder: { fields: names } });
    const one = { decoder: { constant: { ONE: 1 } } };
    const intAsHex: SettingsByType = { int: { decoder: "hex" } };

    it("the value, then its type in the hook file, then its type in the registry, then the rules", () => {
      const own = { decoder: { fields: ["age"] } };
      const types = { Dog: fields("name") };
      const known = { Dog: { decoder: "reference" } };

      expect(valueOf("Dog", rex, { ...own, types, known })).toEqual({ age: 3 });
      expect(valueOf("Dog", rex, { types, known })).toEqual({ name: REX.name });
      expect(valueOf("Dog", rex, { known })).toBe("a Dog");
      expect(decoderOf("Dog", { known, objectId: true }).decode(rex)).toEqual({ type: "Dog", value: "a Dog", objectId: "0x1" });
      expect(valueOf("Dog", rex)).toBe("a Dog");
    });

    it("its type in the hook file before one that the registry has for this value", () => {
      const declared: Settings = { ...one, origin: "registry" };

      expect(valueOf("int", 1, declared)).toBe("ONE");
      expect(valueOf("int", 1, { ...declared, known: intAsHex })).toBe("ONE");
      expect(valueOf("int", 1, { ...declared, types: intAsHex })).toBe("0x1");
      expect(valueOf("int", 1, { ...one, types: intAsHex })).toBe("ONE");
    });

    it("its type in the hook file before one that the registry has for a field or an element", () => {
      const known: SettingsByType = { Dog: { decoder: { fields: [["age", one]] } }, "int[]": one };
      const young = new Thing("Dog", { age: 1 });

      expect([valueOf("Dog", young, { known }), valueOf("int[]", [1], { known })]).toEqual([{ age: "ONE" }, ["ONE"]]);
      expect([valueOf("Dog", young, { known, types: intAsHex }), valueOf("int[]", [1], { known, types: intAsHex })]).toEqual([
        { age: "0x1" },
        ["0x1"],
      ]);
      const types = { ...known, ...intAsHex };
      expect([valueOf("Dog", young, { types }), valueOf("int[]", [1], { types })]).toEqual([{ age: "ONE" }, ["ONE"]]);
    });

    it("the class before that of its superclass, and any in the hook file before all in the registry", () => {
      const type = { type: "Puppy", value: { age: 1 } };

      expect(valueOf("Animal", bit, { types: { Dog: fields("age"), Animal: fields("name") } })).toEqual(type);
      expect(valueOf("Animal", bit, { types: { Dog: fields("age") }, known: { Puppy: { decoder: "reference" } } })).toEqual(type);
      expect(valueOf("Animal", bit, { known: { Animal: fields("name"), Dog: fields("age") } })).toEqual(type);
    });

    it("the values of a map, but never of its keys, which are names", () => {
      const counts = new Map([[1, 1]]);
      const shown = { "1": { type: "int", value: "0x1" } };

      expect(valueOf("map", counts, { decoder: "hex" })).toEqual(shown);
      expect(valueOf("map", counts, { types: intAsHex })).toEqual(shown);
      expect(valueOf("map", counts, { types: { map: { decoder: "hex" } } })).toEqual(shown);
      expect(valueOf("map", counts, { known: { int: one } })).toEqual({ ONE: { type: "int", value: "ONE" } });
    });

    it("the closest source for each setting on its own", () => {
      const types: SettingsByType = { text: { maxLength: 2 } };
      const known: SettingsByType = { text: { decoder: "shout", maxLength: 3 } };

      expect(valueOf("text", "woof", { known })).toBe("WOO!");
      expect(valueOf("text", "woof", { types, known })).toBe("WO!");
      expect(valueOf("text", "woof", { types, known, maxLength: 4 })).toBe("WOOF!");
      expect(valueOf("list", ["woof"], { types, maxLength: 4 })).toEqual([{ type: "text", value: "wo" }]);
    });
  });

  describe("of an object", () => {
    it("depends on its class at runtime, which is shown if it isn't the declared one", () => {
      const decoder = decoderOf("Dog");

      expect(decoder.decode(rex)).toEqual({ type: "Dog", value: "a Dog" });
      expect(decoder.decode(bit).value).toEqual({ type: "Puppy", value: "a Puppy" });
      expect(decoder.decode(null).value).toBeNull();
      expect(valueOf("list", [7, "a", null])).toEqual([
        { type: "int", value: 7 },
        { type: "text", value: "a" },
        { type: "null", value: null },
      ]);
    });

    it("isn't one that runs code of the app, unless a hook file names it or the entry is for exactly this class", () => {
      const types: SettingsByType = { Animal: { decoder: { call: "*" } } };

      expect(valueOf("Dog", rex, { known: types })).toEqual({ voice: "woof" });
      expect(valueOf("Puppy", bit, { known: types })).toBe("a Puppy");
      expect(valueOf("Puppy", bit, { types })).toEqual({ speak: "yip" });
      expect(valueOf("Puppy", bit, { known: { Puppy: types.Animal } })).toEqual({ voice: "yip" });

      const ownerSpeaks = { Dog: { decoder: { fields: [["owner", { decoder: { call: "*" } }]] } } };
      const pet = new Thing("Dog", { owner: bit });
      expect(valueOf("Dog", pet, { known: ownerSpeaks })).toMatchObject({ owner: { type: "Puppy" } });
      expect(valueOf("Dog", pet, { types: ownerSpeaks })).toEqual({ owner: { speak: "yip" } });
    });

    it("shows the fields only of the object that the decoder is for, or of each one of a type", () => {
      const nested = new Thing("Dog", { name: "a", age: 1, owner: rex });

      expect(valueOf("Dog", nested)).toBe("a Dog");
      expect(valueOf("Dog", nested, { decoder: "fields" })).toMatchObject({ age: 1, owner: { type: "Dog", value: "a Dog" } });
      expect(valueOf("Dog", nested, { types: { Dog: { decoder: "fields" } } })).toMatchObject({ age: 1, owner: { type: "Dog", value: { age: 3 } } });
    });

    it("is logged once for each class, with the reason", () => {
      spies.push(spyOn(logger, "isEnabled").mockReturnValue(true));
      for (let i = 0; i < 2; i++) decoderOf("Dog", { types: { Animal: { decoder: { fields: ["age"] } } }, known: {} }).decode(rex);
      expect(messages).toEqual(["info: Decoder for Dog: fields ('types' of the hook file: Animal)"]);
    });

    it("is logged with the name that the hook file has for the type", () => {
      spies.push(spyOn(logger, "isEnabled").mockReturnValue(true));
      class StarredDecoderResolver extends TestDecoderResolver {
        override typeNames(type: string): string[] {
          return [`${type} *`];
        }
        override nameInHookFile(type: string): string {
          return type.replace(" *", "");
        }
      }
      const decodable = { type: "Cat", settingsByType: { Cat: { decoder: "reference" } }, settings: DEFAULT_BASE_DECODER_SETTINGS } as const;
      new StarredDecoderResolver(decodable).resolveDecoder().decode(new Thing("Cat", {}));
      expect(messages).toEqual(["info: Decoder for Cat: reference ('types' of the hook file: Cat)"]);
    });

    it("is only logged for a type that is declared if it isn't the default", () => {
      spies.push(spyOn(logger, "isEnabled").mockReturnValue(true));
      for (const types of [undefined, { int: { decoder: "hex" } }]) decoderOf("int", { types }).decode(3);
      expect(messages).toEqual(["info: Decoder for int: hex ('types' of the hook file: int)"]);
    });
  });

  describe("the constants for a filter", () => {
    const ONE = { decoder: { constant: { ONE: 1 } } };

    it("are those of the decoder of the value or, without one, of its type in the hook file", () => {
      for (const type of ["int", "Dog"]) {
        expect(decoderOf(type, ONE).filterConstants).toEqual({ ONE: 1 });
        expect(decoderOf(type, { types: { [type]: ONE } }).filterConstants).toEqual({ ONE: 1 });
        expect(decoderOf(type, { decoder: "hex", types: { [type]: ONE } }).filterConstants).toBeUndefined();
      }
    });

    it("are also those of the elements", () => {
      expect(decoderOf("int[]", { types: { int: ONE } }).filterConstants).toEqual({ ONE: 1 });
    });
  });

  describe("with constants beyond 2^53, which the host sends as text", () => {
    const constants = { ONE: 1, LARGE: { $integer: "9223372036854775807" } };

    it("names them", () => {
      const decoder = { constant: constants } as unknown as DecoderChoice;
      expect(["9223372036854775807", "9223372036854775806", 1].map((value) => valueOf("int", value, { decoder }))).toEqual([
        "LARGE",
        "9223372036854775806",
        "ONE",
      ]);
      expect(decoderOf("int", { decoder }).filterConstants).toEqual({ ONE: 1, LARGE: "9223372036854775807" });
    });

    it("names their bits", () => {
      const decoder = { bitmask: constants } as unknown as DecoderChoice;
      expect(["9223372036854775807", 3].map((value) => valueOf("int", value, { decoder }))).toEqual([["LARGE"], ["ONE", "0x2"]]);
    });
  });

  describe("that doesn't work", () => {
    it("is left out with a warning if it doesn't fit the value", () => {
      expect(valueOf("int", 5, { name: "n", decoder: "shout", known: { int: { decoder: { constant: { FIVE: 5 } } } } })).toBe("FIVE");
      expect(valueOf("Dog", rex, { name: "pet", decoder: { fields: ["tail"] } })).toBe("a Dog");
      expect(warnings()).toEqual([
        "Decoder 'shout' doesn't fit int 'n'",
        "Decoder 'fields' doesn't fit Dog 'pet': Error: it has no field 'tail', only name, age, owner",
      ]);
    });

    it("applies to the elements of a list if it fits them", () => {
      const decoder = { constant: { ONE: 1 } };

      expect(valueOf("int[]", [1, 2], { decoder })).toEqual(["ONE", 2]);
      expect(valueOf("list", [1], { decoder })).toEqual([{ type: "int", value: "ONE" }]);
      expect(warnings()).toEqual([]);
      expect(valueOf("int[]", [1, 2], { decoder: "shout" })).toEqual([1, 2]);
      expect(warnings()).toEqual(["Decoder 'shout' doesn't fit int[]"]);
    });

    it("is replaced by the next one for a value it fails on, with one warning", () => {
      const decoder = decoderOf("text", { name: "s", decoder: "failing", known: { text: { decoder: "shout" } } });

      expect([decoder.decode("a").value, decoder.decode("b").value]).toEqual(["A!", "B!"]);
      expect(warnings()).toEqual(["Decoder 'failing' failed on text 's': Error: it always fails"]);
    });

    it("leaves the reference of the value, or null if it has none", () => {
      expect(valueOf("Broken", new Thing("Broken", {}), { decoder: "fields" })).toBe("a Broken");
      expect(warnings()).toEqual(["Decoder 'fields' failed on Broken: Error: it can't be read"]);
      expect(valueOf("int[]", {})).toBeNull();
    });

    it("isn't the reason for a slice that can't be used", () => {
      const slice = (length: unknown) => ({ decoder: { constant: { ONE: 1 } }, slice: { length: length as number } });

      expect(valueOf("int[]", [1, 1, 1], slice(2))).toEqual(["ONE", "ONE"]);
      expect(valueOf("int[]", [1, 1, 1], slice(-1))).toBeNull();
      expect(warnings()).toEqual([]);
      expect(valueOf("int[]", [1, 1, 1], slice("x"))).toBeNull();
      expect(warnings()).toEqual(["The 'slice' of int[] can't be used: Error: 'slice.length' must be a non-negative integer, but it is: \"x\""]);
    });

    it("is one that only hooks of another language have", () => {
      expect(valueOf("int", 3, { name: "count", types: { int: { decoder: "nope" } } })).toBe(3);
      expect(warnings()).toEqual(["Decoder 'nope' doesn't fit int 'count': hooks of this language don't have it"]);
    });
  });

  describe("with a maxDepth", () => {
    // Lists in lists, and dogs that own each other.
    const list: unknown[] = [];
    list.push(list);
    const [first, second] = ["a", "b"].map((name) => new Thing("Dog", { name, age: 1 }));
    first.fields.owner = second;
    second.fields.owner = first;
    const depthOf = (type: string, value: unknown, settings: Settings): number => {
      let depth = 0;
      for (let shown = valueOf(type, value, settings); typeof shown === "object"; shown = (type === "list" ? shown[0] : shown.owner).value) depth++;
      return depth;
    };

    it("counts from the first value of a type that contains itself", () => {
      expect(depthOf("list", list, { types: { list: { maxDepth: 3 } } })).toBe(3);
      expect(depthOf("list", list, { types: { list: { maxDepth: 3 } }, maxDepth: 5 })).toBe(5);
      const decoder: DecoderChoice = { fields: [["owner", { maxDepth: 2 }]] };
      expect(depthOf("Dog", first, { types: { Dog: { decoder } } })).toBe(3);
      expect(depthOf("Dog", first, { types: { Dog: { decoder: "fields", maxDepth: 4 } } })).toBe(4);
    });

    it("counts anew in a value of another type", () => {
      const types: SettingsByType = { list: { maxDepth: 1 }, map: { maxDepth: 2 } };
      expect(valueOf("list", [new Map([["a", [1]]])], { types })).toEqual([
        { type: "map", value: { a: { type: "list", value: [{ type: "int", value: 1 }] } } },
      ]);
    });

    it("ends at the highest one, which the stack of a thread has space for", () => {
      for (const settings of [{ maxDepth: 1000 }, { maxDepth: 1000, maxItems: 1 }, { types: { list: { maxDepth: 1000, maxItems: 1 } } }])
        expect(depthOf("list", list, settings)).toBe(HIGHEST_LIMITS.maxDepth);
    });
  });

  describe("of a list with a large maxItems", () => {
    const shown = (length: number, maxItems: number) => {
      const decoder = decoderOf("list", { maxItems });
      return decodeWithItemBudget(
        decoder,
        Array.from({ length }, () => "a"),
      ).value;
    };

    it("shows its elements, up to the limit of all elements in a value", () => {
      expect(shown(3, MAX_ITEMS_PER_VALUE + 1)).toHaveLength(3);
      expect(shown(MAX_ITEMS_PER_VALUE, 100_000)).toHaveLength(MAX_ITEMS_PER_VALUE);
      expect(shown(MAX_ITEMS_PER_VALUE + 1, 100_000).at(-1)).toBe(`[truncated at ${MAX_ITEMS_PER_VALUE}]`);
    });
  });

  describe("of a value with a simple type", () => {
    let registry: object;
    let created: string[];

    beforeEach(() => {
      registry = {};
      created = [];
    });

    class SharingDecoderResolver extends TestDecoderResolver {
      protected override get registry(): object {
        return registry;
      }
      override converterOf(type: string): TestValueConverter {
        created.push(type);
        return super.converterOf(type);
      }
    }

    function sharedDecoderOf(type: string, { name, types, ...settings }: Settings = {}, limits = DEFAULT_BASE_DECODER_SETTINGS) {
      return new SharingDecoderResolver({ type, name, settingsByType: types, settings: normalizeValueSettings(settings, limits) }).resolveDecoder();
    }

    it("is the same for all values of the type, each of which keeps its name", () => {
      const decoders = ["fd", "flags"].map((name) => sharedDecoderOf("int", { name }));
      expect(decoders.map((decoder, i) => decoder.decode(i))).toEqual([
        { type: "int", name: "fd", value: 0 },
        { type: "int", name: "flags", value: 1 },
      ]);
      expect(created).toEqual(["int"]);
    });

    it("isn't the one of a value that has its own settings, other limits or something in `types`", () => {
      const others = [{ maxLength: 3 }, { decoder: "hex" as const }, { types: { int: { decoder: "hex" as const } } }];
      const values = [undefined, ...others].map((settings) => sharedDecoderOf("int", settings).decode(10).value);
      expect(values).toEqual([10, 10, "0xa", "0xa"]);
      sharedDecoderOf("int", {}, { ...DEFAULT_BASE_DECODER_SETTINGS, maxLength: 3 });
      expect(created).toEqual(["int", "int", "int", "int", "int"]);
    });

    it("isn't shared by values that have others in them, as it remembers what it has looked up for those", () => {
      const values: [type: string, value: unknown][] = [
        ["int[]", [1]],
        ["list", ["a"]],
        ["map", new Map([["a", 1]])],
        ["Dog", rex],
      ];
      for (const [type, value] of values) {
        created = [];
        sharedDecoderOf(type).decode(value);
        const byFirst = created;
        created = [];
        sharedDecoderOf(type).decode(value);
        expect(created).toEqual(byFirst);
      }
    });

    it("warns once for each value that it fails on, with its name", () => {
      const names = ["path", "mode", "path"];
      const decoders = names.map((name) => sharedDecoderOf("text", { name }));
      for (const decoder of [...decoders, ...decoders]) expect(decoder.decode({}).value).toBe("a text");
      expect(created).toEqual(["text"]);
      expect(warnings().map((warning) => warning.replace(/: .*/, ""))).toEqual(names.map((name) => `Decoder 'string' failed on text '${name}'`));
    });
  });

  // As a hook that two threads of the app call at the same time: while a decoder waits for the app, the other thread can use it.
  describe("that is used again before it is done", () => {
    it("keeps nothing about a value, also of those in it", () => {
      const lists = () => [1, [rex, ["a", [bit, "b"]]], [["c"], []]];
      const others = () => [[bit, ["d"]], new Map<unknown, unknown>([["e", [rex]]]), "f"];
      const known = { Dog: { decoder: "fields" as const } };
      const decoder = decoderOf("list", { known });
      const seen: unknown[] = [];
      const interrupting = (dog: Thing) =>
        new Thing(dog.className, {
          ...dog.fields,
          get name() {
            seen.push(decoder.decode(others()).value);
            return dog.fields.name;
          },
        });
      const withDogs = (first: Thing, last: Thing) => lists().map((element) => (Array.isArray(element) ? [first, ...element, last] : element));

      expect(decoder.decode(withDogs(interrupting(rex), interrupting(bit))).value).toEqual(valueOf("list", withDogs(rex, bit), { known }));
      expect(seen).toEqual(Array(4).fill(valueOf("list", others(), { known })));
    });

    it("decodes an object in an object of the same class", () => {
      const known = { Dog: { decoder: "fields" as const } };
      const decoder = decoderOf("Dog", { known });
      const nested = new Thing("Dog", { name: "A", age: 1, owner: new Thing("Dog", { name: "B", age: 2, owner: rex }) });
      const shown = valueOf("Dog", nested, { known });

      expect([nested, rex, nested].map((dog) => decoder.decode(dog).value)).toEqual([shown, REX, shown]);
    });

    it("is replaced by the next one for both values", () => {
      let interrupt: (() => void) | undefined;
      class InterruptedDecoderResolver extends TestDecoderResolver {
        // While the next decoder is created.
        protected override ruleFor(type: string): TypeRule<any> {
          const run = interrupt;
          interrupt = undefined;
          run?.();
          return super.ruleFor(type);
        }
      }
      const decodable = { type: "text", settings: DEFAULT_BASE_DECODER_SETTINGS };
      const decoder = new InterruptedDecoderResolver(decodable, { text: { decoder: "failing" } }).resolveDecoder();
      let other: unknown;
      interrupt = () => (other = decoder.decode("b").value);

      expect(decoder.decode("a").value).toBe("a");
      expect(other).toBe("b");
    });
  });

  describe("of a type with its own decoder", () => {
    it("shows each value in the way that it needs", () => {
      expect(valueOf("option", new Option("none"))).toBe("none");
      expect(valueOf("option", new Option("some", 10))).toEqual({ some: 10 });
    });

    it("is passed on to the elements if a value has some", () => {
      const hex = { types: { option: { decoder: "hex" } } };

      expect(valueOf("option", new Option("some", 10), hex)).toEqual({ some: "0xa" });
      expect(valueOf("option", new Option("none"), hex)).toBe("none");
      expect(warnings()).toEqual([]);
    });

    it("is shown as JSON in the keys of a map, as such a value has no reference", () => {
      const keys = [new Option("none"), new Option("some", 10)];

      expect(Object.keys(valueOf("map", new Map(keys.map((key) => [key, 1]))))).toEqual(["none", '{"some":10}']);
    });
  });

  describe("fields and call", () => {
    it("shows the chosen ones, with another name and settings if they have them", () => {
      const decoder = { fields: [["name", "called", { decoder: "shout" }], "a*"], call: [["speak", { maxLength: 2 }]] };

      expect(valueOf("Dog", rex, { types: { Animal: { decoder } } })).toEqual({ called: "REX!", age: 3, speak: "wo" });
      expect(valueOf("Dog", rex, { types: { Animal: { decoder: { call: [["speak", "says"]] } } } })).toEqual({ says: "woof" });
    });

    it("shows a field that is called __proto__", () => {
      const sly = new Thing("Sly", { ["__proto__"]: rex });

      expect(Object.entries(valueOf("Sly", sly, { decoder: "fields" }))).toEqual([["__proto__", { type: "Dog", value: "a Dog" }]]);
      expect(Object.keys(valueOf("Dog", rex, { decoder: { fields: [["age", "__proto__"], "name"] } }))).toEqual(["__proto__", "name"]);
    });

    it("leaves out one that is missing, with a warning", () => {
      expect(valueOf("Dog", rex, { name: "pet", decoder: { fields: ["age", "tail"] } })).toEqual({ age: 3 });
      expect(warnings()).toEqual(["Dog 'pet' has no field 'tail', only name, age, owner"]);
    });
  });
});
