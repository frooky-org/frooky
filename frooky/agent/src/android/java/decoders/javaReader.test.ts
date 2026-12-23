import Java from "frida-java-bridge";
import type { DecoderArgValues } from "../../../shared/decoders/decoderArgs";
import { MAX_DEPTH_MARKER } from "../../../shared/decoders/recursiveDecoder";
import { DEFAULT_BASE_DECODER_SETTINGS } from "../../../shared/defaultValues";
import type { DecoderChoice, DecoderSettings } from "../../../shared/frookySettings";
import { JavaDecoderResolver } from "./javaDecoderResolver";

const decoderOf = (type: string, settings: Partial<DecoderSettings> = {}) =>
  JavaDecoderResolver.resolveDecoder({ type, settings: { ...DEFAULT_BASE_DECODER_SETTINGS, ...settings } });

const valueOf = (type: string, value: unknown, settings?: Partial<DecoderSettings>, slice?: DecoderArgValues): any =>
  decoderOf(type, settings).decode(value as Java.Wrapper, slice).value;

const javaBytes = (...bytes: number[]) => Java.array("byte", bytes) as unknown as Java.Wrapper;
const javaString = (text: string): Java.Wrapper => Java.use("java.lang.String").$new(text);
const typed = (type: string, value: unknown) => ({ type, value });
const typedString = (value: string) => ({ type: "java.lang.String", value });

function javaList(...elements: unknown[]): Java.Wrapper {
  const list = Java.use("java.util.ArrayList").$new();
  for (const element of elements) list.add(element);
  return list;
}

const array = (type: string, values: any[]) => Java.array(type, values);

describe("Java primitives and strings", () => {
  it("shows a primitive as a JSON value, and a long as text to keep its 64 bits", () => {
    const maxLong = Java.use("java.lang.Long").$new("9223372036854775807").longValue();

    expect(valueOf("int", 42)).toBe(42);
    expect(valueOf("boolean", false)).toBe(false);
    expect(valueOf("double", 2.718281828459045)).toBe(2.718281828459045);
    expect(valueOf("char", "A")).toBe("A");
    expect(valueOf("long", maxLong, { maxLength: 3 })).toBe("9223372036854775807");
  });

  it("cuts a string at maxLength characters", () => {
    expect(valueOf("java.lang.String", "hello world", { maxLength: 5 })).toBe("hello...");
    expect(valueOf("java.lang.String", "hello", { maxLength: 5 })).toBe("hello");
    expect(valueOf("java.lang.String", javaString("hello world"), { maxLength: 5 })).toBe("hello...");
    expect(valueOf("java.lang.String", null)).toBeNull();
  });

  it("shows a boxed value as what it holds, with its class if another type is declared", () => {
    const boxed = (name: string, value: any) => (Java.use(`java.lang.${name}`) as any).valueOf(value);

    expect(valueOf("java.lang.Integer", boxed("Integer", 7))).toBe(7);
    expect(valueOf("java.lang.Object", boxed("Integer", -7))).toEqual(typed("java.lang.Integer", -7));
    expect(valueOf("java.lang.Object", boxed("Boolean", true))).toEqual(typed("java.lang.Boolean", true));
    expect(valueOf("java.lang.Object", boxed("Long", int64("-5")))).toEqual(typed("java.lang.Long", "-5"));
    expect(valueOf("java.lang.Object", boxed("Double", 1.5))).toEqual(typed("java.lang.Double", 1.5));
    expect(valueOf("java.lang.Object", boxed("Character", "x"))).toEqual(typed("java.lang.Character", "x"));
  });
});

describe("Java arrays", () => {
  it("lists the elements of a primitive array", () => {
    expect(valueOf("[I", array("int", [1, -2, 3]))).toEqual([1, -2, 3]);
    expect(valueOf("[Z", array("boolean", [true, false]))).toEqual([true, false]);
    expect(valueOf("[S", array("short", [1000, -3000]))).toEqual([1000, -3000]);
    expect(valueOf("[F", array("float", [1.5, 2.5]))).toEqual([1.5, 2.5]);
    expect(valueOf("[D", array("double", [3.14]))).toEqual([3.14]);
    expect(valueOf("[J", array("long", [1234567890]))).toEqual(["1234567890"]);
    expect(valueOf("[I", array("int", []))).toEqual([]);
  });

  it("shows a byte[] as text or hex, as byteFormat says", () => {
    const text = javaBytes(0x66, 0x72, 0x6f);

    expect(valueOf("[B", text)).toBe("fro");
    expect(valueOf("[B", javaBytes(0, -1, 0x41))).toBe("0x00ff41");
    expect(valueOf("[B", text, { byteFormat: "hex" })).toBe("0x66726f");
    expect(valueOf("[B", javaBytes(0, 0x4b, -1), { byteFormat: "string" })).toBe(".K.");
    expect(valueOf("[B", javaBytes())).toBe("");
    expect(valueOf("[B", javaBytes(), { byteFormat: "hex" })).toBe("0x");
    expect(valueOf("[B", javaBytes(0x61, -61, -68), { maxLength: 2 })).toBe("a...");
  });

  it("shows a char[] as text", () => {
    const chars = array("char", ["p", "w", "d"]);

    expect(valueOf("[C", chars)).toBe("pwd");
    expect(valueOf("[C", chars, { maxLength: 2 })).toBe("pw...");
  });

  it("decodes the elements of an object array, those of another class with their type", () => {
    expect(valueOf("[Ljava.lang.String;", array("java.lang.String", ["a", "b"]))).toEqual(["a", "b"]);
    expect(valueOf("[[I", array("[I", [array("int", [1, 2]), array("int", [3])]))).toEqual([[1, 2], [3]]);
    expect(valueOf("[Ljava.lang.Object;", array("java.lang.Object", [javaList("a"), javaString("b"), null]))).toEqual([
      typed("java.util.ArrayList", [typedString("a")]),
      typedString("b"),
      null,
    ]);
  });

  it("cuts an array at maxItems and stops at maxDepth", () => {
    expect(valueOf("[I", array("int", [1, 2, 3]), { maxItems: 2 })).toEqual([1, 2, "[truncated at 2]"]);
    expect(valueOf("[Ljava.lang.String;", array("java.lang.String", ["a", "b"]), { maxItems: 1 })).toEqual(["a", "[truncated at 1]"]);
    expect(valueOf("[Ljava.lang.Object;", array("java.lang.Object", [javaList("a"), javaString("b")]), { maxDepth: 1 })).toEqual([
      typed("java.util.ArrayList", MAX_DEPTH_MARKER),
      typedString("b"),
    ]);
    expect(valueOf("[I", null)).toBeNull();
  });

  it("shows a slice of an array, cut to its end", () => {
    const ints = array("int", [1, 2, 3, 4]);

    expect(valueOf("[I", ints, {}, { offset: 1, length: 2 })).toEqual([2, 3]);
    expect(valueOf("[I", ints, {}, { offset: "3", length: 10 })).toEqual([4]);
    expect(valueOf("[I", ints, { maxItems: 1 }, { offset: 1 })).toEqual([2, "[truncated at 1]"]);
    expect(valueOf("[B", javaBytes(0x2d, 0x68, 0x69, 0x2d), {}, { offset: 1, length: 2 })).toBe("hi");
    expect(valueOf("[C", array("char", "xxpwxx".split("")), {}, { offset: 2, length: 2 })).toBe("pw");
    expect(valueOf("[Ljava.lang.String;", array("java.lang.String", ["a", "b", "c"]), {}, { offset: 1 })).toEqual(["b", "c"]);
  });

  it("shows null for a slice with a negative length, e.g. of a read() at the end of a stream", () => {
    expect(valueOf("[B", javaBytes(1), {}, { length: -1 })).toBeNull();
    expect(valueOf("[I", array("int", [1]), {}, { length: -1 })).toBeNull();
  });

  it("lets only arrays be sliced", () => {
    const rolesOf = (type: string, decoder?: DecoderChoice) => decoderOf(type, { decoder }).sliceRoles;

    for (const type of ["[B", "[I", "[Ljava.lang.String;"]) expect([type, rolesOf(type)]).toEqual([type, ["length", "offset"]]);
    for (const type of ["int", "java.lang.String", "java.util.List", "java.nio.ByteBuffer"]) expect([type, rolesOf(type)]).toEqual([type, []]);
    expect(rolesOf("[B", "hex")).toEqual(["length", "offset"]);
    expect(rolesOf("[B", "hashCode")).toEqual([]);
  });
});

describe("the runtime class of a Java value", () => {
  it("decides for each call how a value is shown", () => {
    const decoder = decoderOf("java.lang.Object");
    const valueNow = (value: unknown) => decoder.decode(value as Java.Wrapper).value;

    expect(valueNow(javaString("text"))).toEqual(typedString("text"));
    expect(valueNow(javaList("a"))).toEqual(typed("java.util.ArrayList", [typedString("a")]));
    expect(valueNow(javaBytes(0x68, 0x69))).toEqual(typed("[B", "hi"));
    expect(valueNow(null)).toBeNull();
  });

  it("is also used for arrays in a list and in a map", () => {
    const strings = Java.use("java.lang.reflect.Array").newInstance.overload("java.lang.Class", "int");
    const objects = strings.call(Java.use("java.lang.reflect.Array"), Java.use("java.lang.String").class, 1);
    Java.use("java.lang.reflect.Array").set(objects, 0, javaString("a"));
    const map = Java.use("java.util.HashMap").$new();
    map.put("names", objects);
    map.put("ids", Java.cast((array("int", [1, 2]) as any).$h, Java.use("java.lang.Object")));

    expect(valueOf("java.util.HashMap", map)).toEqual({ names: typed("[Ljava.lang.String;", ["a"]), ids: typed("[I", [1, 2]) });
    expect(valueOf("java.util.ArrayList", javaList(objects))).toEqual([typed("[Ljava.lang.String;", ["a"])]);
  });

  it("isn't mistaken for the class of the same name of another class loader", () => {
    const packageName: string = Java.use("android.app.ActivityThread").currentPackageName();
    const loader = Java.use("java.lang.ClassLoader").getSystemClassLoader();
    const objects = [1, 2].map((value) => {
      const factory = new (Java.ClassFactory as any)();
      factory.loader = Java.use("dalvik.system.PathClassLoader").$new("", loader);
      factory.cacheDir = `/data/data/${packageName}/cache`;
      const object = factory.registerClass({ name: "frooky.test.SameName", fields: { value: "int" } }).$new();
      object.value.value = value;
      return object;
    });
    const decoder = decoderOf("java.lang.Object");

    expect(decoder.decode(objects[0]).value).toEqual(typed("frooky.test.SameName", { value: 1 }));
    expect(decoder.decode(objects[1]).value).toMatch(/^frooky\.test\.SameName@/);
  });
});
