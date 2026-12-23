import Java from "frida-java-bridge";
import { decodeWithItemBudget, MAX_DEPTH_MARKER, MAX_ITEMS_PER_VALUE_MARKER } from "../../../shared/decoders/recursiveDecoder";
import { DEFAULT_BASE_DECODER_SETTINGS } from "../../../shared/defaultValues";
import type { DecoderSettings } from "../../../shared/frookySettings";
import { JavaDecoderResolver } from "./javaDecoderResolver";

function valueOf(type: string, value: unknown, settings: Partial<DecoderSettings> = {}): any {
  const decoder = JavaDecoderResolver.resolveDecoder({ type, settings: { ...DEFAULT_BASE_DECODER_SETTINGS, ...settings } });
  return decoder.decode(value as Java.Wrapper).value;
}

const javaBytes = (...bytes: number[]) => Java.array("byte", bytes) as unknown as Java.Wrapper;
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

function javaMap(entries: [unknown, unknown][], type = "java.util.LinkedHashMap"): Java.Wrapper {
  const map = Java.use(type).$new();
  for (const [key, value] of entries) map.put(key, value);
  return map;
}

describe("rules for texts", () => {
  it("shows an enum by the name of its constant, also one whose constants have classes of their own", () => {
    const seconds = Java.use("java.util.concurrent.TimeUnit").SECONDS.value;

    expect(valueOf("java.lang.Thread$State", Java.use("java.lang.Thread$State").RUNNABLE.value)).toBe("RUNNABLE");
    expect(valueOf("java.lang.Object", Java.use("java.math.RoundingMode").HALF_UP.value)).toEqual(typed("java.math.RoundingMode", "HALF_UP"));
    expect(valueOf("java.lang.Object", seconds).value).toBe("SECONDS");
  });

  it("shows the text of a CharSequence, a number of any size, and a date in UTC", () => {
    expect(valueOf("java.lang.StringBuilder", Java.use("java.lang.StringBuilder").$new("abcdef"), { maxLength: 3 })).toBe("abc...");
    expect(valueOf("java.math.BigInteger", Java.use("java.math.BigInteger").$new("123456789012345678901"))).toBe("123456789012345678901");
    expect(valueOf("java.math.BigDecimal", Java.use("java.math.BigDecimal").$new("1.50"))).toBe("1.50");
    expect(valueOf("java.util.Date", Java.use("java.util.Date").$new(int64(0)))).toBe("1970-01-01T00:00:00.000Z");
  });
});

describe("rules for lists", () => {
  it("lists the elements of an Iterable, each by its own class", () => {
    expect(valueOf("java.util.List", javaList("a", null, integer(1), javaList()))).toEqual(
      typed("java.util.ArrayList", [typedString("a"), typed("null", null), typed("java.lang.Integer", 1), typed("java.util.ArrayList", [])]),
    );
  });

  it("cuts a list at maxItems and its texts at maxLength, and stops at maxDepth", () => {
    expect(valueOf("java.util.ArrayList", javaList("first", "second", "third"), { maxItems: 2, maxLength: 3 })).toEqual([
      typedString("fir..."),
      typedString("sec..."),
      "[truncated at 2]",
    ]);
    expect(valueOf("java.util.ArrayList", javaList(javaList("a")), { maxDepth: 1 })).toEqual([typed("java.util.ArrayList", MAX_DEPTH_MARKER)]);
  });

  it("shows what a read-only or synchronized view wraps", () => {
    const Collections = Java.use("java.util.Collections");

    expect(valueOf("java.util.List", Collections.unmodifiableList(javaList("a"))).value).toEqual([typedString("a")]);
    expect(valueOf("java.util.Map", Collections.synchronizedMap(javaMap([["a", "b"]]))).value).toEqual({ a: typedString("b") });
  });

  it("doesn't read an Iterable that this changes", () => {
    const directory = Java.use("java.nio.file.Paths").get("/system/etc", Java.array("java.lang.String", []));
    const stream = Java.use("java.nio.file.Files").newDirectoryStream(directory);

    expect(Array.isArray(valueOf("java.nio.file.DirectoryStream", stream).value)).toBe(false);
    // The second call of iterator() would throw.
    expect(stream.iterator().hasNext()).toBe(true);
    Java.cast(stream, Java.use("java.io.Closeable")).close();
  });

  it("stops expanding a list that holds itself once the items of the value are used up", () => {
    const list = javaList();
    for (let i = 0; i < 100; i++) list.add(list);
    const decoder = JavaDecoderResolver.resolveDecoder({ type: "java.util.ArrayList", settings: DEFAULT_BASE_DECODER_SETTINGS });
    const start = Date.now();

    expect(JSON.stringify(decodeWithItemBudget(decoder, list))).toContain(MAX_ITEMS_PER_VALUE_MARKER);
    expect(Date.now() - start).toBeLessThan(10_000);
  });
});

describe("rules for maps", () => {
  it("shows a map as an object, also with a null key, equal texts and `__proto__`", () => {
    const map = javaMap([
      ["__proto__", "a"],
      [null, "b"],
      ["null", null],
    ]);

    expect(JSON.stringify(valueOf("java.util.LinkedHashMap", map))).toBe(
      '{"__proto__":{"type":"java.lang.String","value":"a"},"null":{"type":"java.lang.String","value":"b"},"null #2":{"type":"null","value":null}}',
    );
  });

  it("cuts a map at maxItems and its texts, but not its keys, at maxLength, and stops at maxDepth", () => {
    const map = javaMap([
      ["session", "abcdef"],
      ["b", javaList()],
    ]);

    expect(valueOf("java.util.LinkedHashMap", map, { maxItems: 1, maxLength: 3 })).toEqual({
      session: typedString("abc..."),
      "...": "[truncated at 1]",
    });
    expect(valueOf("java.util.LinkedHashMap", map, { maxDepth: 1 }).b).toEqual(typed("java.util.ArrayList", MAX_DEPTH_MARKER));
    expect(valueOf("java.util.LinkedHashMap", map, { maxDepth: 1 }).session).toEqual(typedString("abcdef"));
  });

  it("reads a map that is an Iterable too as a map", () => {
    const Headers = registerTestClass({
      name: "frooky.test.Headers",
      superClass: Java.use("java.util.LinkedHashMap"),
      implements: [Java.use("java.lang.Iterable")],
      methods: {
        iterator: { returnType: "java.util.Iterator", argumentTypes: [], implementation: () => null },
        // The bridge wants an implementation for the default methods too.
        spliterator: { returnType: "java.util.Spliterator", argumentTypes: [], implementation: () => null },
        forEach: { returnType: "void", argumentTypes: ["java.util.function.Consumer"], implementation: () => undefined },
      },
    });
    const headers = Headers.$new();
    headers.put("Accept", "text/html");

    expect(valueOf("java.util.Map", headers, { decoder: "elements" })).toEqual({ Accept: typedString("text/html") });
  });

  it("shows a key like any other value if that is a text, otherwise by its class and hash code", () => {
    const map = javaMap([
      [Java.use("java.lang.Thread$State").NEW.value, "enum"],
      [integer(5), "number"],
      [Java.use("java.lang.String").class, "class"],
      [Java.use("java.io.File").$new("/data/x"), "file"],
      [Java.use("java.util.Date").$new(int64(0)), "date"],
      [javaList("a"), "list"],
      [Java.use("java.util.Random").$new(), "object"],
    ]);

    const [list, object, ...others] = Object.keys(valueOf("java.util.LinkedHashMap", map)).reverse();

    // JavaScript puts a number first.
    expect(others.reverse()).toEqual(["5", "NEW", "class java.lang.String", "/data/x", "1970-01-01T00:00:00.000Z"]);
    expect([list, object].map((key) => key.replace(/@[0-9a-f]+$/, "@"))).toEqual(["java.util.Random@", "java.util.ArrayList@"]);
  });

  it("shows the columns of ContentValues", () => {
    const values = Java.use("android.content.ContentValues").$new();
    values.put("name", "Alice");
    values.put("blob", javaBytes(0, 1));
    values.putNull("empty");

    const decoded = valueOf("android.content.ContentValues", values);

    expect(decoded).toEqual({ name: typedString("Alice"), blob: typed("[B", "0x0001"), empty: typed("null", null) });
    expect(valueOf("android.content.ContentValues", Java.cast(values, Java.use("java.lang.Object")), { maxItems: 1 })["..."]).toBe(
      "[truncated at 1]",
    );
  });
});

describe("rules for objects of Android and Java", () => {
  it("show the text of a class with a toString() of its own", () => {
    const text = (value: Java.Wrapper) => valueOf("java.lang.Object", value).value;

    expect(text(Java.use("java.io.File").$new("/data/x"))).toBe("/data/x");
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

  it("show the fields of any other, and of one that can hold an object of the app", () => {
    const packet = valueOf("java.net.DatagramPacket", Java.use("java.net.DatagramPacket").$new(javaBytes(0x68, 0x69), 2));
    const pair = valueOf("android.util.Pair", Java.use("android.util.Pair").$new(integer(1), Java.use("java.util.Locale").US.value));

    expect(packet).toMatchObject({ buf: "hi", length: 2, address: null });
    expect(pair).toEqual({ first: typed("java.lang.Integer", 1), second: typed("java.util.Locale", "en_US") });
  });

  it("show the class and hash code of an object without fields, or with too many of them", () => {
    const activityThread = Java.use("android.app.ActivityThread").currentActivityThread();
    const object = Java.use("java.lang.Object").$new();
    const hashCode = (Java.use("java.lang.System").identityHashCode(object) >>> 0).toString(16);

    expect(valueOf("java.lang.Object", object)).toBe(`java.lang.Object@${hashCode}`);
    expect(valueOf("android.app.ActivityThread", activityThread)).toMatch(/^android\.app\.ActivityThread@[0-9a-f]+$/);
  });
});

describe("rules for objects of the app", () => {
  let profileClass: Java.Wrapper | undefined;
  function profile(name: string | null, friend: Java.Wrapper | null = null): Java.Wrapper {
    profileClass ??= registerTestClass({
      name: "frooky.test.Profile",
      fields: { name: "java.lang.String", age: "int", admin: "boolean", friend: "java.lang.Object" },
      methods: { toString: { returnType: "java.lang.String", argumentTypes: [], implementation: () => "not called" } },
    });
    const instance = profileClass.$new();
    instance.name.value = name;
    instance.age.value = 42;
    instance.admin.value = true;
    instance.friend.value = friend;
    return instance;
  }

  it("show its fields in the order of their names, also if it has a toString()", () => {
    expect(JSON.stringify(valueOf("frooky.test.Profile", profile("alice")))).toBe('{"admin":true,"age":42,"friend":null,"name":"alice"}');
  });

  it("show the objects in it, but only two levels of them", () => {
    const chain = profile("a", profile("b", profile("c")));

    const decoded = valueOf("java.lang.Object", chain).value;

    expect(decoded.friend.value.name).toBe("b");
    expect(decoded.friend.value.friend.value).toMatch(/^frooky\.test\.Profile@[0-9a-f]+$/);
  });
});
