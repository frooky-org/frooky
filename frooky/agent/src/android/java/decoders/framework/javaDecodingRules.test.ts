import Java from "frida-java-bridge";
import { MAX_DEPTH_MARKER } from "../../../../shared/decoders/framework/expansionLimit";
import type { DecoderArgValues } from "../../../../shared/decoders/framework/decoderArgs";
import { DEFAULT_BASE_DECODER_SETTINGS } from "../../../../shared/defaultValues";
import type { DecoderSettings } from "../../../../shared/frookySettings";
import { setFridaTypesInLogs } from "../../../../shared/logTypeName";
import { javaIdentityHashCode } from "../helpers/javaValues";
import { JavaDecoderResolver } from "./javaDecoderResolver";

const decoderOf = (type: string, settings: Partial<DecoderSettings> = {}) =>
  new JavaDecoderResolver({ type, settings: { ...DEFAULT_BASE_DECODER_SETTINGS, ...settings } }).resolveDecoder();

const valueOf = (type: string, value: unknown, settings?: Partial<DecoderSettings>, slice?: DecoderArgValues): any =>
  decoderOf(type, settings).decode(value, slice).value;

const javaBytes = (...bytes: number[]) => Java.array("byte", bytes) as unknown as Java.Wrapper;
const javaString = (text: string): Java.Wrapper => Java.use("java.lang.String").$new(text);
const array = (type: string, values: any[]) => Java.array(type, values);
const typed = (type: string, value: unknown) => ({ type, value });
const typedString = (value: string) => ({ type: "java.lang.String", value });

function javaList(...elements: unknown[]): Java.Wrapper {
  const list = Java.use("java.util.ArrayList").$new();
  for (const element of elements) list.add(element);
  return list;
}

// Java.registerClass() writes a file, for which an app needs a folder of its own, and it changes the class loader.
function registerTestClass(spec: Java.ClassSpec): Java.Wrapper {
  const { loader } = Java.classFactory;
  Java.classFactory.cacheDir = `/data/data/${Java.use("android.app.ActivityThread").currentPackageName()}/cache`;
  const testClass = Java.registerClass(spec);
  (Java.classFactory as { loader: Java.Wrapper | null }).loader = loader;
  return testClass;
}

const integer = (value: number) => (Java.use("java.lang.Integer") as any).valueOf(value);

describe("rules for objects of Android and Java", () => {
  it("show the text of a class with a toString() of its own", () => {
    const text = (value: Java.Wrapper) => valueOf("java.lang.Object", value).value;

    expect(text(Java.use("java.io.File").$new("/data/x"))).toBe("/data/x");
    expect(text(Java.use("android.util.Pair").$new(integer(1), Java.use("java.util.Locale").US.value))).toBe("Pair{1 en_US}");
    expect(text(Java.use("java.net.URL").$new("https://example.org/a"))).toBe("https://example.org/a");
    expect(text(Java.use("java.util.Locale").US.value)).toBe("en_US");
    expect(text(Java.use("java.time.Duration").ofSeconds(int64(90)))).toBe("PT1M30S");
    expect(text(Java.use("java.net.Socket").$new())).toBe("Socket[unconnected]");
    expect(text(Java.use("java.net.InetSocketAddress").createUnresolved("example.org", 443))).toContain("example.org");
    expect(text(Java.use("android.view.KeyEvent").$new(0, 29))).toContain("keyCode=KEYCODE_A");
    expect(text(Java.use("android.content.ComponentName").$new("com.example", "com.example.Main"))).toBe(
      "ComponentInfo{com.example/com.example.Main}",
    );
  });

  it("show the class and id of any other", () => {
    const object = Java.use("java.lang.Object").$new();

    expect(valueOf("java.lang.Object", object)).toBe(`java.lang.Object@${javaIdentityHashCode(object)}`);
  });
});

describe("rules for objects of the app", () => {
  it("show a nested class without a toString() like the types of the event, also as the key of a map", () => {
    const object = registerTestClass({ name: "frooky.test.Outer$Empty" }).$new();
    const map = Java.use("java.util.HashMap").$new();
    map.put(object, javaString("a"));
    const shown = () => [valueOf("frooky.test.Outer$Empty", object), Object.keys(valueOf("java.util.HashMap", map))];
    const id = javaIdentityHashCode(object);

    expect(shown()).toEqual([`frooky.test.Outer.Empty@${id}`, [`frooky.test.Outer.Empty@${id}`]]);
    setFridaTypesInLogs(true);
    try {
      expect(shown()).toEqual([`frooky.test.Outer$Empty@${id}`, [`frooky.test.Outer$Empty@${id}`]]);
    } finally {
      setFridaTypesInLogs(false);
    }
  });

  let profileClass: Java.Wrapper | undefined;
  function profile(name: string | null, friend: Java.Wrapper | null = null): Java.Wrapper {
    profileClass ??= registerTestClass({
      name: "frooky.test.Profile",
      fields: { name: "java.lang.String", age: "int", admin: "boolean", friend: "java.lang.Object" },
    });
    const instance = profileClass.$new();
    instance.name.value = name;
    instance.age.value = 42;
    instance.admin.value = true;
    instance.friend.value = friend;
    return instance;
  }

  it("show its class and id, and its fields in the order of their names if the hook file asks for them", () => {
    const object = profile("alice", profile("bob"));
    const fields = valueOf("frooky.test.Profile", object, { decoder: "fields" });

    expect(valueOf("frooky.test.Profile", object)).toBe(`frooky.test.Profile@${javaIdentityHashCode(object)}`);
    expect(Object.keys(fields)).toEqual(["admin", "age", "friend", "name"]);
    expect(fields).toMatchObject({ admin: true, age: 42, name: "alice" });
    expect(fields.friend.value).toMatch(/^frooky\.test\.Profile@[0-9a-f]+$/);
  });
});

describe("Java primitives and strings", () => {
  it("shows a primitive as a JSON value, and a long as text to keep its 64 bits", () => {
    const maxLong = Java.use("java.lang.Long").$new("9223372036854775807").longValue();

    expect(valueOf("int", 42)).toBe(42);
    expect(valueOf("boolean", false)).toBe(false);
    expect(valueOf("double", 2.718281828459045)).toBe(2.718281828459045);
    expect(valueOf("char", "A")).toBe("A");
    expect(valueOf("long", maxLong, { maxLength: 3 })).toBe("9223372036854775807");
  });

  it("shows a float or double without a JSON number as Java writes it", () => {
    const shown = [NaN, Infinity, -Infinity].map((value) => ["float", "double"].map((type) => valueOf(type, value)));

    expect(shown).toEqual([
      ["NaN", "NaN"],
      ["Infinity", "Infinity"],
      ["-Infinity", "-Infinity"],
    ]);
    expect(valueOf("java.lang.Object", (Java.use("java.lang.Double") as any).valueOf(NaN))).toEqual(typed("java.lang.Double", "NaN"));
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
    expect(valueOf("java.lang.Object", boxed("Byte", -1))).toEqual(typed("java.lang.Byte", -1));
    expect(valueOf("java.lang.Object", boxed("Short", -1))).toEqual(typed("java.lang.Short", -1));
    expect(valueOf("java.lang.Object", boxed("Boolean", true))).toEqual(typed("java.lang.Boolean", true));
    expect(valueOf("java.lang.Object", boxed("Long", int64("-5")))).toEqual(typed("java.lang.Long", -5));
    expect(valueOf("java.lang.Object", boxed("Float", 1.5))).toEqual(typed("java.lang.Float", 1.5));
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
    expect(valueOf("[D", array("double", [3.14, NaN]))).toEqual([3.14, "NaN"]);
    expect(valueOf("[J", array("long", [1234567890, int64("-9223372036854775807")]))).toEqual([1234567890, "-9223372036854775807"]);
    expect(valueOf("[I", array("int", []))).toEqual([]);
  });

  it("shows the elements of a primitive array as the hook file says", () => {
    expect(valueOf("[J", array("long", [1, -1]), { decoder: "hex" })).toEqual(["0x1", "0xffffffffffffffff"]);
    expect(valueOf("[J", array("long", [1, 2]), { decoder: { constant: { ONE: 1 } } })).toEqual(["ONE", 2]);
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

  it("cuts a char[] like a string, not in the middle of a character of two units", () => {
    const text = "ab\u{1f600}c";
    const chars = array("char", text.split(""));

    for (const maxLength of [2, 3, 4, 5]) {
      expect(valueOf("[C", chars, { maxLength })).toBe(valueOf("java.lang.String", javaString(text), { maxLength }));
    }
    expect(valueOf("[C", chars, { maxLength: 3 })).toBe("ab...");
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
    expect(valueOf("[I", array("int", [1, 2, 3]), { maxItems: 2, decoder: "hex" })).toEqual(["0x1", "0x2", "[truncated at 2]"]);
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
    expect(valueOf("[I", ints, { decoder: "hex" }, { offset: 1, length: 2 })).toEqual(["0x2", "0x3"]);
    expect(valueOf("[I", ints, {}, { offset: 3, length: 10 })).toEqual([4]);
    expect(valueOf("[I", ints, { maxItems: 1 }, { offset: 1 })).toEqual([2, "[truncated at 1]"]);
    expect(valueOf("[B", javaBytes(0x2d, 0x68, 0x69, 0x2d), {}, { offset: 1, length: 2 })).toBe("hi");
    expect(valueOf("[C", array("char", "xxpwxx".split("")), {}, { offset: 2, length: 2 })).toBe("pw");
    expect(valueOf("[Ljava.lang.String;", array("java.lang.String", ["a", "b", "c"]), {}, { offset: 1 })).toEqual(["b", "c"]);
  });

  it("shows null for a slice with a negative length, e.g. of a read() at the end of a stream", () => {
    expect(valueOf("[B", javaBytes(1), {}, { length: -1 })).toBeNull();
    expect(valueOf("[I", array("int", [1]), {}, { length: -1 })).toBeNull();
  });

  it("takes only an integer as the length of a slice", () => {
    for (const type of ["int", "long", "java.lang.Integer", "java.lang.Object"]) expect([type, decoderOf(type, {}).countIn]).toEqual([type, "value"]);
    for (const type of ["double", "java.lang.String", "[B"]) expect([type, decoderOf(type, {}).countIn]).toEqual([type, undefined]);
  });

  it("lets only arrays be sliced", () => {
    for (const type of ["[B", "[I", "[Ljava.lang.String;"]) expect([type, decoderOf(type, {}).isSliceable]).toEqual([type, true]);
    for (const type of ["int", "java.lang.String", "java.util.List", "java.nio.ByteBuffer"])
      expect([type, decoderOf(type, {}).isSliceable]).toEqual([type, false]);
  });
});
