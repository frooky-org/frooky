import Java from "frida-java-bridge";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../../shared/defaultValues";
import type { JavaHookDeclaration } from "../../../shared/hook/hookDeclaration";
import { toFridaTypeName } from "../../../shared/input/inputJavaNames";
import { logger } from "../../../shared/logger";
import { setFridaTypesInLogs } from "../../../shared/logTypeName";
import type { JavaHook } from "./javaHook";
import { resolveMethodHooks } from "./javaMethodResolver";

// Java.registerClass() writes a file, for which an app needs a folder of its own, and it changes the class loader.
function registerTestClass(spec: Java.ClassSpec): Java.Wrapper {
  const { loader } = Java.classFactory;
  Java.classFactory.cacheDir = `/data/data/${Java.use("android.app.ActivityThread").currentPackageName()}/cache`;
  const testClass = Java.registerClass(spec);
  (Java.classFactory as { loader: Java.Wrapper | null }).loader = loader;
  return testClass;
}

function javaHook(method: string, overrides: Partial<JavaHookDeclaration> = {}): JavaHookDeclaration {
  return { javaClass: "java.lang.String", method, hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS, ...overrides };
}

describe("resolveMethodHooks()", () => {
  const string = () => Java.use("java.lang.String");

  it("resolves every overload, with params from their argument types", () => {
    const hooks = resolveMethodHooks([string()], javaHook("indexOf"))!;

    expect(hooks).toHaveLength(string().indexOf.overloads.length);
    const intOverload = hooks.find((hook) => hook.method.argumentTypes.map((t) => t.className).join(",") === "int");
    expect(intOverload!.params).toEqual([{ type: "int", direction: "in", declaringClass: "java.lang.String", settings: DEFAULT_DECODER_SETTINGS }]);
  });

  it("resolves only the declared overload, and none if it doesn't exist", () => {
    const resolve = (type: string) =>
      resolveMethodHooks([string()], javaHook("indexOf", { params: [{ type, direction: "in" as const, settings: DEFAULT_DECODER_SETTINGS }] }));

    const hooks = resolve("int")!;

    expect(hooks).toHaveLength(1);
    expect(hooks[0].params![0].declaringClass).toBe("java.lang.String");
    expect(resolve("java.lang.Thread")).toBeNull();
  });

  it("resolves the overload without parameters for empty params", () => {
    const hooks = resolveMethodHooks([Java.use("java.lang.Object")], javaHook("wait", { javaClass: "java.lang.Object", params: [] }))!;

    expect(hooks.map((hook) => [hook.params, hook.method.argumentTypes.length])).toEqual([[[], 0]]);
  });

  it("resolves declared params to the method itself, not to a bridge method with other return type", () => {
    // Its bridge methods return an AbstractStringBuilder or an Appendable.
    const params = [{ type: "java.lang.String", direction: "in" as const, settings: DEFAULT_DECODER_SETTINGS }];

    const hooks = resolveMethodHooks([Java.use("java.lang.StringBuilder")], javaHook("append", { javaClass: "java.lang.StringBuilder", params }))!;

    expect(hooks.map((hook) => hook.returns?.type)).toEqual(["java.lang.StringBuilder"]);
  });

  it("resolves a param as it is written if another overload only differs in '.' and '$'", () => {
    const outer = `com.frooky.test.Types${Date.now()}`;
    const types = [`${outer}$Both`, `${outer}.Both`];
    const { loader } = Java.classFactory;
    Java.classFactory.cacheDir = `/data/data/${Java.use("android.app.ActivityThread").currentPackageName()}/cache`;
    try {
      // Each class loader has the one before as its parent, so the last class finds both types.
      for (const name of types) Java.registerClass({ name });
      const javaClass = Java.registerClass({
        name: `${outer}User`,
        methods: { send: types.map((type) => ({ returnType: "void", argumentTypes: [type], implementation: () => {} })) },
      });

      const resolved = types.map((type) => {
        const params = [{ type, direction: "in" as const, settings: DEFAULT_DECODER_SETTINGS }];
        return resolveMethodHooks([javaClass], javaHook("send", { javaClass: javaClass.$className, params }))!.map((hook) => hook.params![0].type);
      });

      expect(resolved).toEqual(types.map((type) => [type]));
    } finally {
      (Java.classFactory as { loader: Java.Wrapper | null }).loader = loader;
    }
  });

  it("applies returns without params to every overload", () => {
    const returns = { ...DEFAULT_DECODER_SETTINGS, decoder: "hex" as const };

    const hooks = resolveMethodHooks([string()], javaHook("indexOf", { returns }))!;

    expect(hooks).toHaveLength(string().indexOf.overloads.length);
    for (const hook of hooks) expect(hook.returns).toEqual({ type: "int", declaringClass: "java.lang.String", settings: returns });
  });

  it("resolves an overload with nested classes written with '.', with the real types of the method", () => {
    const param = (type: string) => ({ type, direction: "in" as const, settings: DEFAULT_DECODER_SETTINGS });
    const resolve = (javaClass: string, method: string, type: string) =>
      resolveMethodHooks([Java.use(javaClass)], javaHook(method, { javaClass, params: [param(type)] }))!;

    const direct = resolve("android.content.ClipData", "addItem", "android.content.ClipData.Item");
    const array = resolve("android.app.Notification$Builder", "setActions", "[Landroid.app.Notification.Action;");
    const inherited = resolve("android.app.ListActivity", "registerActivityLifecycleCallbacks", "android.app.Application.ActivityLifecycleCallbacks");

    expect(direct.map((hook) => hook.params![0].type)).toEqual(["android.content.ClipData$Item"]);
    expect(array.map((hook) => hook.params![0].type)).toEqual(["[Landroid.app.Notification$Action;"]);
    expect(inherited.map((hook) => hook.params![0].type)).toEqual(["android.app.Application$ActivityLifecycleCallbacks"]);
  });

  describe("with types written without their package", () => {
    const resolve = (javaClass: string, method: string, ...types: string[]) => {
      const params = types.map((type) => ({ type: toFridaTypeName(type), direction: "in" as const, settings: DEFAULT_DECODER_SETTINGS }));
      const warnSpy = spyOn(logger, "warn");
      try {
        const hooks = resolveMethodHooks([Java.use(javaClass)], javaHook(method, { javaClass, params })) ?? [];
        return {
          types: hooks.map((hook) => hook.params!.map(({ type }) => type)),
          warnings: warnSpy.mock.calls.map(([message]) => message as string),
        };
      } finally {
        warnSpy.mockRestore();
      }
    };

    it("finds the overload that takes such a class, with the real types of the method", () => {
      expect(resolve("java.lang.StringBuilder", "append", "String").types).toEqual([["java.lang.String"]]);
      expect(resolve("android.content.Intent", "putExtra", "String", "java.lang.String[]").types).toEqual([
        ["java.lang.String", "[Ljava.lang.String;"],
      ]);
      expect(resolve("android.content.Intent", "putExtra", "String", "Bundle").types).toEqual([["java.lang.String", "android.os.Bundle"]]);
      expect(resolve("android.content.ClipData", "addItem", "ClipData.Item").types).toEqual([["android.content.ClipData$Item"]]);
      expect(resolve("java.util.Stack", "addAll", "Collection").types).toEqual([["java.util.Collection"]]);
    });

    it("skips a blocked overload", () => {
      const { types, warnings } = resolve("java.lang.Class", "forName", "String");

      expect(types).toEqual([]);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("Skipping hook for java method 'forName(java.lang.String)' from class 'java.lang.Class':");
    });

    it("skips the hook if the type fits several overloads, and lists them", () => {
      registerTestClass({
        name: "org.owasp.frooky.test.Dates",
        methods: {
          add: [
            { returnType: "void", argumentTypes: ["java.util.Date"], implementation: () => {} },
            { returnType: "void", argumentTypes: ["java.sql.Date"], implementation: () => {} },
          ],
        },
      });

      expect(resolve("org.owasp.frooky.test.Dates", "add", "java.sql.Date").types).toEqual([["java.sql.Date"]]);
      const { types, warnings } = resolve("org.owasp.frooky.test.Dates", "add", "Date");
      expect(types).toEqual([]);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("Skipping overload for method 'add(Date)'. It fits ");
      expect(warnings[0]).toContain("(java.util.Date)");
      expect(warnings[0]).toContain("(java.sql.Date)");
    });
  });

  it("says how to write a param's name if it is declared as a type", () => {
    const warnSpy = spyOn(logger, "warn");
    const warningOf = (...types: string[]) => {
      warnSpy.mockClear();
      const params = types.map((type) => ({ type, direction: "in" as const, settings: DEFAULT_DECODER_SETTINGS }));
      resolveMethodHooks([string()], javaHook("concat", { params }));
      return String(warnSpy.mock.calls[0][0]);
    };
    try {
      expect(warningOf("String", "text")).toBe(
        "Skipping overload for method 'concat(String, text)'. The overload does not exist. If 'text' is the name of the parameter, write 'params: [[String, text]]'.",
      );
      expect(warningOf("[B", "bytes")).toContain(`write 'params: [["byte[]", bytes]]'`);
      expect(warningOf("String", "int")).toContain("does not exist.");
      expect(warningOf("String", "int")).not.toContain("is the name");
      expect(warningOf("int", "Text")).not.toContain("is the name");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("writes types in log messages as in Java, or in the syntax of Frida if set", () => {
    const params = [{ type: "[J", direction: "in" as const, settings: DEFAULT_DECODER_SETTINGS }];
    const warnSpy = spyOn(logger, "warn");
    try {
      resolveMethodHooks([string()], javaHook("indexOf", { params }));
      setFridaTypesInLogs(true);
      resolveMethodHooks([string()], javaHook("indexOf", { params }));
      expect(warnSpy.mock.calls.map(([message]) => message)).toEqual([
        "Skipping overload for method 'indexOf(long[])'. The overload does not exist.",
        "Skipping overload for method 'indexOf([J)'. The overload does not exist.",
      ]);
    } finally {
      setFridaTypesInLogs(false);
      warnSpy.mockRestore();
    }
  });

  it("names the class if a parameter of one of its methods has a type that the app doesn't have", () => {
    const javaClass = registerTestClass({
      name: `com.frooky.test.MissingType${Date.now()}`,
      methods: { send: { returnType: "void", argumentTypes: ["com.frooky.test.Missing"], implementation: () => {} } },
    });
    const warnSpy = spyOn(logger, "warn");
    try {
      expect(resolveMethodHooks([javaClass], javaHook("sen*", { javaClass: javaClass.$className }))).toBeNull();
      expect(warnSpy.mock.calls.map(([message]) => message)).toEqual([
        `Skipping hook for 'sen*' of '${javaClass.$className}': java.lang.NoClassDefFoundError: Failed resolution of: Lcom/frooky/test/Missing;`,
      ]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("skips the blocked overloads of a method", () => {
    const javaClass = Java.use("java.lang.Class");
    const hooks = resolveMethodHooks([javaClass], javaHook("forName", { javaClass: "java.lang.Class" }))!;

    const paramTypes = hooks.map((hook) => hook.method.argumentTypes.map((t) => t.className).join(","));
    expect(paramTypes).not.toContain("java.lang.String");
    expect(paramTypes).toContain("java.lang.String,boolean,java.lang.ClassLoader");
    expect(hooks).toHaveLength(javaClass.forName.overloads.length - 1);
  });

  it("names the constructors `$init`", () => {
    const stringBuilder = Java.use("java.lang.StringBuilder");
    const hooks = resolveMethodHooks([stringBuilder], javaHook("$init", { javaClass: "java.lang.StringBuilder" }))!;

    expect(hooks).toHaveLength(stringBuilder.$init.overloads.length);
    for (const hook of hooks) expect(hook.methodName).toBe("$init");
  });

  it("skips blocked constructors", () => {
    const warnSpy = spyOn(logger, "warn");
    const params = [{ type: "java.lang.String", direction: "in" as const, settings: DEFAULT_DECODER_SETTINGS }];

    const all = resolveMethodHooks([string()], javaHook("$init"));
    const declared = resolveMethodHooks([string()], javaHook("$init", { params }));
    warnSpy.mockRestore();

    expect(all).toBeNull();
    expect(declared).toBeNull();
  });

  it("returns null if the method doesn't exist in any of the classes", () => {
    expect(resolveMethodHooks([string()], javaHook("doesNotExist"))).toBeNull();
  });

  it("resolves a '*' pattern to every overload of each matching method", () => {
    const hooks = resolveMethodHooks([string()], javaHook("*ndexOf"))!;

    expect([...new Set(hooks.map((hook) => hook.methodName))].sort()).toEqual(["indexOf", "lastIndexOf"]);
    expect(hooks).toHaveLength(string().indexOf.overloads.length + string().lastIndexOf.overloads.length);
  });

  it("resolves the declared overload of the methods a '*' pattern matches, without warning about the others", () => {
    const warnSpy = spyOn(logger, "warn");
    const params = [{ type: "int", direction: "in" as const, settings: DEFAULT_DECODER_SETTINGS }];

    const hooks = resolveMethodHooks([string()], javaHook("*", { params }))!;
    const warnCount = warnSpy.mock.calls.length;
    warnSpy.mockRestore();

    expect(hooks.map((hook) => hook.methodName)).toContain("indexOf");
    expect(hooks.map((hook) => hook.methodName)).toContain("charAt");
    expect(warnCount).toBe(0);
  });

  it("warns once if a '*' pattern matches no method", () => {
    const warnSpy = spyOn(logger, "warn");
    const inClass = javaHook("foo*");
    const inClasses = javaHook("foo*", { javaClass: "java.lang.*" });
    for (const declaration of [inClass, inClass, inClasses, inClasses]) expect(resolveMethodHooks([string()], declaration)).toBeNull();
    resolveMethodHooks([string()], javaHook("foo*", { includeSubclasses: true }));
    const messages = warnSpy.mock.calls.map(([message]) => message as string);
    warnSpy.mockRestore();

    expect(messages).toEqual([
      "Skipping hook for 'foo*': the class 'java.lang.String' declares no method that matches it.",
      "Skipping hook for 'foo*': no loaded class that matches 'java.lang.*' declares a method that matches it.",
    ]);
  });

  it("matches a '*' pattern only against the methods the class declares itself", () => {
    expect(resolveMethodHooks([string()], javaHook("wait*"))).toBeNull();
    expect(resolveMethodHooks([string()], javaHook("*"))!.map((hook) => hook.methodName)).not.toContain("$init");
  });

  describe("a method the class inherits", () => {
    const use = (name: string) => Java.use(name);
    const declaration = (javaClass: string, method: string) => javaHook(method, { javaClass });

    it("is resolved as the method of the declaring class, to be recorded for instances of the hooked class only", () => {
      const infoSpy = spyOn(logger, "info");
      const hooks = resolveMethodHooks([use("java.util.Stack")], declaration("java.util.Stack", "addElement"))!;
      const messages = infoSpy.mock.calls.map(([message]) => message as string);
      infoSpy.mockRestore();

      expect(hooks).toHaveLength(1);
      expect(hooks[0].method.holder.$className).toBe("java.util.Vector");
      expect(hooks[0].inheritedBy!.$className).toBe("java.util.Stack");
      // the constants of `decoder: constant` are those of the hooked class
      expect(hooks[0].params![0].declaringClass).toBe("java.util.Stack");
      expect(messages).toContain(
        "'java.util.Stack' inherits 'addElement' from 'java.util.Vector'. Only the calls on instances of 'java.util.Stack' are recorded.",
      );
    });

    it("is resolved with its declared overload", () => {
      const params = [{ type: "java.lang.Object", name: "element", direction: "in" as const, settings: DEFAULT_DECODER_SETTINGS }];

      const hooks = resolveMethodHooks([use("java.util.Stack")], { ...declaration("java.util.Stack", "addElement"), params })!;

      expect(hooks).toHaveLength(1);
      expect(hooks[0].inheritedBy!.$className).toBe("java.util.Stack");
      expect(hooks[0].params![0]).toEqual({ ...params[0], declaringClass: "java.util.Stack" });
    });

    const overloadsOf = (hooks: JavaHook[] | null) =>
      (hooks ?? [])
        .map(({ method, inheritedBy }) => {
          const types = method.argumentTypes.map((type) => type.className).join(", ");
          return [`${method.holder.$className}.${method.methodName}(${types})`, inheritedBy?.$className];
        })
        .sort(([a], [b]) => String(a).localeCompare(String(b)));

    it("is found next to the overloads that the class has itself, but not what the class overrides", () => {
      const [stream, filterStream] = ["java.io.BufferedInputStream", "java.io.FilterInputStream"];

      const hooks = resolveMethodHooks([use(stream)], declaration(stream, "read"));

      // InputStream declares read() and read(byte[]) too.
      expect(overloadsOf(hooks)).toEqual([
        [`${stream}.read()`, undefined],
        [`${stream}.read([B, int, int)`, undefined],
        [`${filterStream}.read([B)`, stream],
      ]);
      const inherited = hooks!.find(({ inheritedBy }) => inheritedBy)!;
      expect([inherited.params![0].declaringClass, inherited.returns!.declaringClass]).toEqual([stream, stream]);
    });

    it("isn't found if it is private in the superclass", () => {
      const [editText, textView] = ["android.widget.EditText", "android.widget.TextView"];
      const privateOverload = ["java.lang.CharSequence", "android.widget.TextView$BufferType", "boolean", "int"];
      expect(use(textView).setText.overload(...privateOverload)).toBeDefined();

      const hooks = resolveMethodHooks([use(editText)], declaration(editText, "setText"));

      expect(overloadsOf(hooks)).toEqual([
        [`${editText}.setText(java.lang.CharSequence, ${textView}$BufferType)`, undefined],
        [`${textView}.setText([C, int, int)`, editText],
        [`${textView}.setText(int)`, editText],
        [`${textView}.setText(int, ${textView}$BufferType)`, editText],
        [`${textView}.setText(java.lang.CharSequence)`, editText],
      ]);
    });

    it("skips only the static overloads of a superclass, naming the class to hook", () => {
      const warnSpy = spyOn(logger, "warn");
      const stub = "android.view.ViewStub";
      const hooks = resolveMethodHooks([use(stub)], declaration(stub, "inflate"));
      const messages = warnSpy.mock.calls.map(([message]) => message as string);
      warnSpy.mockRestore();

      expect(overloadsOf(hooks)).toEqual([[`${stub}.inflate()`, undefined]]);
      expect(messages).toEqual([
        "Skipping hook for 'inflate(android.content.Context, int, android.view.ViewGroup)'. 'android.view.ViewStub' inherits this static method from 'android.view.View': hook it there with 'javaClass: android.view.View'.",
      ]);
    });

    it("is hooked next to a static overload of the same superclass, by its name and by its params", () => {
      // Vector has elementAt(int), and for itself a static elementAt(Object[], int).
      const [stack, vector] = ["java.util.Stack", "java.util.Vector"];
      const params = [{ type: "int", direction: "in" as const, settings: DEFAULT_DECODER_SETTINGS }];
      expect(
        use(vector)
          .elementAt.overloads.map(({ type }: Java.Method) => type === Java.MethodType.Static)
          .sort(),
      ).toEqual([false, true]);
      const warnSpy = spyOn(logger, "warn");

      const byName = resolveMethodHooks([use(stack)], declaration(stack, "elementAt"));
      const byParams = resolveMethodHooks([use(stack)], { ...declaration(stack, "elementAt"), params });
      const messages = warnSpy.mock.calls.map(([message]) => message as string);
      warnSpy.mockRestore();

      expect([byName, byParams].map(overloadsOf)).toEqual(Array(2).fill([[`${vector}.elementAt(int)`, stack]]));
      expect(messages).toEqual([
        "Skipping hook for 'elementAt(java.lang.Object[], int)'. 'java.util.Stack' inherits this static method from 'java.util.Vector': hook it there with 'javaClass: java.util.Vector'.",
      ]);
    });

    it("is only hooked in the superclass if a class pattern matches this one too", () => {
      const classes = ["java.io.BufferedInputStream", "java.io.FilterInputStream"];

      const hooks = resolveMethodHooks(classes.map(use), declaration("java.io.*InputStream", "read"));

      expect(overloadsOf(hooks).filter(([, inheritedBy]) => inheritedBy)).toEqual([]);
      expect(hooks!.map(({ method }) => method.holder.$className)).toContain("java.io.FilterInputStream");
    });

    it("has no `inheritedBy` if the class declares or overrides the method", () => {
      const declared = resolveMethodHooks([use("java.util.Stack")], declaration("java.util.Stack", "push"))!;
      const overridden = resolveMethodHooks([use("java.util.LinkedHashMap")], declaration("java.util.LinkedHashMap", "get"))!;

      expect(declared[0].inheritedBy).toBeUndefined();
      expect(overridden[0].inheritedBy).toBeUndefined();
      expect(overridden[0].method.holder.$className).toBe("java.util.LinkedHashMap");
    });

    it("is hooked once if a class pattern matches the declaring class too", () => {
      const hooks = resolveMethodHooks([use("java.util.Vector"), use("java.util.Stack")], declaration("java.util.*", "addElement"))!;

      expect(hooks).toHaveLength(1);
      expect(hooks[0].method.holder.$className).toBe("java.util.Vector");
      expect(hooks[0].inheritedBy).toBeUndefined();
    });

    it("is skipped if the method of the declaring class is blocked", () => {
      const warnSpy = spyOn(logger, "warn");
      const hooks = resolveMethodHooks([use("java.util.Stack")], declaration("java.util.Stack", "getClass"));
      const messages = warnSpy.mock.calls.map(([message]) => message as string);
      warnSpy.mockRestore();

      expect(hooks).toBeNull();
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain("Skipping hook for java method 'getClass' from class 'java.lang.Object':");
    });

    it("skips a static method, whose calls can't be told apart by an instance, naming the class to hook", () => {
      const warnSpy = spyOn(logger, "warn");
      const hooks = resolveMethodHooks([use("android.os.HandlerThread")], declaration("android.os.HandlerThread", "currentThread"));
      const messages = warnSpy.mock.calls.map(([message]) => message as string);
      warnSpy.mockRestore();

      expect(hooks).toBeNull();
      expect(messages).toEqual([
        "Skipping hook for 'currentThread'. 'android.os.HandlerThread' inherits this static method from 'java.lang.Thread': hook it there with 'javaClass: java.lang.Thread'.",
      ]);
    });

    it("finds a declared overload that only a superclass has, next to the overloads of the class", () => {
      // BufferedInputStream declares read() and read(byte[], int, int), FilterInputStream read(byte[])
      const read = (...types: string[]) => ({
        ...declaration("java.io.BufferedInputStream", "read"),
        params: types.map((type) => ({ type, direction: "in" as const, settings: DEFAULT_DECODER_SETTINGS })),
      });
      const warnSpy = spyOn(logger, "warn");

      const hooks = [read("[B"), read("[B", "int", "int"), read("java.lang.String")].flatMap(
        (hook) => resolveMethodHooks([use("java.io.BufferedInputStream")], hook) ?? [],
      );
      const messages = warnSpy.mock.calls.map(([message]) => message as string);
      warnSpy.mockRestore();

      expect(
        hooks.map((resolved) => [resolved.method.holder.$className, resolved.inheritedBy?.$className, resolved.method.argumentTypes.length]),
      ).toEqual([
        ["java.io.FilterInputStream", "java.io.BufferedInputStream", 1],
        ["java.io.BufferedInputStream", undefined, 3],
      ]);
      expect(hooks[0].params![0].declaringClass).toBe("java.io.BufferedInputStream");
      expect(messages).toEqual(["Skipping overload for method 'read(java.lang.String)'. The overload does not exist."]);
    });
  });

  describe("interfaces, abstract methods, and includeSubclasses", () => {
    it("skips interface instance methods and abstract methods when includeSubclasses is false, suggesting includeSubclasses: true", () => {
      const warnSpy = spyOn(logger, "warn");
      try {
        const ifaceHooks = resolveMethodHooks(
          [Java.use("javax.net.ssl.X509TrustManager")],
          javaHook("checkServerTrusted", { javaClass: "javax.net.ssl.X509TrustManager" }),
        );
        const abstractHooks = resolveMethodHooks(
          [Java.use("android.webkit.WebSettings")],
          javaHook("setJavaScriptEnabled", { javaClass: "android.webkit.WebSettings" }),
        );
        const warnings = warnSpy.mock.calls.map(([message]) => String(message));

        expect(ifaceHooks).toBeNull();
        expect(abstractHooks).toBeNull();
        expect(warnings).toHaveLength(2);
        expect(warnings[0]).toContain("on interface 'javax.net.ssl.X509TrustManager'");
        expect(warnings[0]).toContain("includeSubclasses: true");
        expect(warnings[1]).toContain("abstract method 'setJavaScriptEnabled' of 'android.webkit.WebSettings'");
        expect(warnings[1]).toContain("includeSubclasses: true");
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("resolves concrete subtype implementations without warnings and skips synthetic bridge overloads", () => {
      const warnSpy = spyOn(logger, "warn");
      try {
        const uriHooks = resolveMethodHooks(
          [Java.use("android.net.Uri"), Java.use("android.net.Uri$StringUri")],
          javaHook("getScheme", { javaClass: "android.net.Uri", includeSubclasses: true }),
          new Set(["android.net.Uri"]),
        )!;
        // Integer implements Comparable<Integer> with compareTo(Integer) and a synthetic bridge compareTo(Object).
        const compareHooks = resolveMethodHooks([Java.use("java.lang.Integer")], javaHook("compareTo", { javaClass: "java.lang.Integer" }))!;

        expect(warnSpy).not.toHaveBeenCalled();
        expect(uriHooks.map((h) => [h.method.holder.$className, h.inheritedBy, h.returns?.declaringClass])).toEqual([
          ["android.net.Uri$StringUri", undefined, "android.net.Uri"],
        ]);
        expect(compareHooks.map((h) => h.method.argumentTypes.map((t) => t.className))).toEqual([["java.lang.Integer"]]);
      } finally {
        warnSpy.mockRestore();
      }
    });
  });
});
