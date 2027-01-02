import Java from "frida-java-bridge";
import { DEFAULT_BASE_DECODER_SETTINGS } from "../../../../shared/defaultValues";
import type { DecoderSettings } from "../../../../shared/frookySettings";
import { hasOwnText, runsAppCode, typeNames } from "./javaAppCode";
import { javaIdentityHashCode } from "./javaValues";
import { JavaDecoderResolver } from "../framework/javaDecoderResolver";

function valueOf(type: string, value: unknown, settings: Partial<DecoderSettings> = {}): any {
  const decoder = new JavaDecoderResolver({ type, settings: { ...DEFAULT_BASE_DECODER_SETTINGS, ...settings } }).resolveDecoder();
  return decoder.decode(value).value;
}

const javaString = (text: string): Java.Wrapper => Java.use("java.lang.String").$new(text);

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

type Method = [returnType: string, result: unknown, ...argumentTypes: string[]];
type SpySpec = { superClass?: string; implements?: string; fields?: Record<string, string>; methods: Record<string, Method> };

const calls: string[] = [];

// A class of the app that writes down the calls of its methods.
function spyClass(name: string, spec: SpySpec): Java.Wrapper {
  const spies = Object.entries(spec.methods).map(([method, [returnType, result, ...argumentTypes]]) => {
    const implementation = () => {
      calls.push(`${name}.${method}`);
      return typeof result === "function" ? result() : result;
    };
    return [method, { returnType, argumentTypes, implementation }];
  });
  try {
    return registerTestClass({
      name: `frooky.test.${name}`,
      ...(spec.superClass && { superClass: Java.use(spec.superClass) }),
      ...(spec.implements && { implements: [Java.use(spec.implements)] }),
      ...(spec.fields && { fields: spec.fields }),
      methods: Object.fromEntries(spies),
    });
  } catch (e) {
    // The bridge wants an implementation for the default methods of an interface too.
    const missing = [...String(e).matchAll(/([\w.$[;]+) ([\w$]+)\(([^)]*)\)/g)];
    if (!String(e).includes("Missing implementation") || missing.length === 0) throw e;
    const resultOf = (type: string) => (type === "boolean" ? false : /^(int|long|short|byte)$/.test(type) ? 0 : null);
    const stubs = missing.map(([, type, method, types]): [string, Method] => [method, [type, resultOf(type), ...(types ? types.split(", ") : [])]]);
    return spyClass(name, { ...spec, methods: { ...Object.fromEntries(stubs), ...spec.methods } });
  }
}

const text = (result: string): Method => ["java.lang.String", result];

const SPIES: Record<string, SpySpec> = {
  Plain: {
    fields: { id: "int" },
    methods: { toString: text("plain"), hashCode: ["int", 1], getSecret: text("s"), isValid: ["boolean", true] },
  },
  Text: { superClass: "android.text.SpannableStringBuilder", methods: { toString: text("text"), length: ["int", 4], hashCode: ["int", 1] } },
  Items: { superClass: "java.util.AbstractList", methods: { get: ["java.lang.Object", () => javaString("item"), "int"], size: ["int", 1] } },
  Entries: { superClass: "java.util.AbstractMap", fields: { id: "int" }, methods: { entrySet: ["java.util.Set", null] } },
  Elements: { implements: "java.lang.Iterable", methods: { iterator: ["java.util.Iterator", null] } },
  Moment: { superClass: "java.util.Date", methods: { getTime: ["long", 0], toString: text("never") } },
  SecretKey: {
    implements: "java.security.Key",
    fields: { alias: "java.lang.String" },
    methods: { getAlgorithm: text("X"), getFormat: text("X"), getEncoded: ["[B", null] },
  },
  Handler: {
    implements: "java.lang.reflect.InvocationHandler",
    methods: {
      invoke: ["java.lang.Object", null, "java.lang.Object", "java.lang.reflect.Method", "[Ljava.lang.Object;"],
    },
  },
  App: { superClass: "android.app.Application", methods: { getPackageName: text("wrong"), onCreate: ["void", undefined] } },
  Request: { implements: "android.webkit.WebResourceRequest", methods: { getMethod: text("GET") } },
  Failure: {
    superClass: "java.lang.Exception",
    methods: { getMessage: text("m"), toString: text("t"), getCause: ["java.lang.Throwable", null] },
  },
};

const spyClasses = new Map<string, Java.Wrapper>();
function spy(name: string): Java.Wrapper {
  if (!spyClasses.has(name)) spyClasses.set(name, spyClass(name, SPIES[name]));
  return spyClasses.get(name)!.$new();
}

describe("decoding an object of the app", () => {
  beforeEach(() => {
    calls.length = 0;
  });

  for (const name of ["Elements", "SecretKey", "Handler", "Request"]) {
    it(`calls no method of a class without a toString(), like ${name}`, () => {
      const value = spy(name);
      const map = Java.use("java.util.IdentityHashMap").$new();
      map.put(value, value);
      const message = Java.use("android.os.Message").$new();
      message.obj.value = value;
      const holders = [
        javaList(value),
        map,
        message,
        Java.use("android.util.Pair").$new(value, value),
        Java.use("java.util.Optional").of(value),
        Java.use("java.util.EventObject").$new(value),
        Java.use("java.util.concurrent.atomic.AtomicReference").$new(value),
      ];
      calls.length = 0;

      for (const settings of [{}, { decoder: "reference" }, { decoder: "fields" }] as const) {
        for (const object of [value, ...holders]) valueOf("java.lang.Object", object, settings);
      }

      expect(calls).toEqual([]);
    });
  }

  it("shows the text of a class with a toString() of its own, also inside another object", () => {
    const plain = spy("Plain");

    expect(valueOf("java.lang.Object", plain).value).toBe("plain");
    expect(valueOf("java.util.List", javaList(plain)).value).toEqual([{ type: "frooky.test.Plain", value: "plain" }]);
    expect(valueOf("java.lang.CharSequence", spy("Text")).value).toBe("text");
    expect(valueOf("java.util.List", spy("Items")).value).toBe("[item]");
    expect(calls.filter((call) => /hashCode|getSecret|isValid/.test(call))).toEqual([]);
  });

  it("shows the lists and maps of Kotlin's standard library by their elements, although they are classes of the app", () => {
    const list = Java.use("kotlin.collections.ArrayDeque").$new();
    list.add(javaString("a"));
    // Of buildMap {}.
    const map = Java.use("kotlin.collections.builders.MapBuilder").$new();
    map.put(javaString("key"), javaString("b"));

    expect(valueOf("java.util.List", list).value).toEqual([{ type: "java.lang.String", value: "a" }]);
    expect(valueOf("java.util.Map", map).value).toEqual({ key: { type: "java.lang.String", value: "b" } });
  });

  it("shows a context of the app by the one of Android that it wraps", () => {
    const app = spy("App");
    const context = Java.cast(Java.use("android.app.ActivityThread").currentApplication(), Java.use("android.content.Context"));
    app.mBase.value = context;

    expect(valueOf("android.content.Context", app).value.packageName).toBe(context.getPackageName());
    expect(calls).toEqual([]);
  });

  it("shows the class and id of an object without a toString(), or whose toString() fails", () => {
    const key = spy("SecretKey");
    // Its entrySet() returns null.
    const entries = spy("Entries");

    expect(valueOf("java.security.Key", key).value).toBe(`frooky.test.SecretKey@${javaIdentityHashCode(key)}`);
    expect(valueOf("java.util.Map", entries).value).toBe(`frooky.test.Entries@${javaIdentityHashCode(entries)}`);
  });

  it("calls no method of a Proxy, also if Android's class loader has it", () => {
    const interfaces = Java.array("java.lang.Class", [Java.use("java.util.List").class]);
    const proxy = Java.use("java.lang.reflect.Proxy").newProxyInstance(null, interfaces, spy("Handler"));
    calls.length = 0;

    expect(valueOf("java.lang.Object", proxy).value).toBe(`${proxy.$className}@${javaIdentityHashCode(proxy)}`);
    expect(calls).toEqual([]);
  });

  it("calls methods of the app if the hook file names a decoder that needs them", () => {
    expect(valueOf("java.lang.Object", spy("Plain"), { decoder: "string" })).toBe("plain");
    expect(valueOf("java.lang.Object", spy("Plain"), { decoder: { call: ["getSecret"] } })).toEqual({ getSecret: "s" });
    expect(valueOf("java.util.List", spy("Items"), { decoder: "elements" })).toEqual([{ type: "java.lang.String", value: "item" }]);
    expect(calls).toContain("Items.get");
  });
});

describe("runsAppCode()", () => {
  it("is false for classes of Android, and for a class of the app that overrides none of their methods", () => {
    const Subclass = registerTestClass({ name: "frooky.test.PlainList", superClass: Java.use("java.util.ArrayList") });
    valueOf("java.lang.Object", Subclass.$new());

    expect(runsAppCode("java.util.ArrayList", "java.lang.Iterable")).toBe(false);
    expect(runsAppCode("frooky.test.PlainList", "java.lang.Iterable")).toBe(false);
  });
});

describe("hasOwnText()", () => {
  it("is true for a class with a toString() of its own, not only that of java.lang.Object", () => {
    const names = ["java.util.UUID", "java.io.File", "java.lang.Object", "java.util.Random", "android.os.Message"];

    expect(names.filter(hasOwnText)).toEqual(["java.util.UUID", "java.io.File", "android.os.Message"]);
  });
});

describe("typeNames()", () => {
  it("has the class, its superclasses, its interfaces and java.lang.Object, each before what it extends", () => {
    const names = typeNames("java.util.ArrayList");

    expect(names.slice(0, 3)).toEqual(["java.util.ArrayList", "java.util.AbstractList", "java.util.AbstractCollection"]);
    expect(names.indexOf("java.util.List")).toBeLessThan(names.indexOf("java.util.Collection"));
    expect(names.indexOf("java.util.Collection")).toBeLessThan(names.indexOf("java.lang.Iterable"));
    expect(names.at(-1)).toBe("java.lang.Object");
    expect(new Set(names).size).toBe(names.length);
  });
});
