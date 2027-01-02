import Java from "frida-java-bridge";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../../shared/defaultValues";
import type { JavaHookDeclaration } from "../../../shared/hook/hookDeclaration";
import { toFridaTypeName } from "../../../shared/input/inputJavaNames";
import { logger } from "../../../shared/logger";
import { setFridaTypesInLogs } from "../../../shared/logTypeName";
import type { JavaHook } from "./javaHook";
import { needsSubtypes, resolveMethodHooks } from "./javaMethodResolver";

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

const resolveTypes = (types: Java.Wrapper[], declaration: JavaHookDeclaration, subtypes: Java.Wrapper[] = []): JavaHook[] | null =>
  resolveMethodHooks({ types, subtypes, allTypes: types }, declaration);

describe("resolveMethodHooks()", () => {
  const string = () => Java.use("java.lang.String");

  it("tells a static method from one with the same name in another class, but not from its overloads", () => {
    const classes = ["java.lang.Math", "java.lang.StrictMath"].map((name) => Java.use(name));
    const hooks = resolveTypes(classes, javaHook("addExact", { javaClass: "java.lang.*Math" }))!;
    const callsOf = (className: string) =>
      new Set(hooks.filter(({ method }) => method.holder.$className === className).map((hook) => hook.sameHookCalls));

    const [calls, others] = [callsOf("java.lang.Math"), callsOf("java.lang.StrictMath")];

    expect([hooks.length, calls.size, others.size]).toEqual([4, 1, 1]);
    expect(calls.has([...others][0])).toBe(false);
  });

  it("resolves every overload, with params from their argument types", () => {
    const hooks = resolveTypes([string()], javaHook("indexOf"))!;

    expect(hooks).toHaveLength(string().indexOf.overloads.length);
    const intOverload = hooks.find((hook) => hook.method.argumentTypes.map((t) => t.className).join(",") === "int");
    expect(intOverload!.params).toEqual([
      { type: "int", direction: "in", declaringClass: Java.use("java.lang.String"), settings: DEFAULT_DECODER_SETTINGS },
    ]);
  });

  it("gives the settings of the hook and the `types` of the hook file to the values that the hook doesn't declare", () => {
    const decoderSettings = { ...DEFAULT_BASE_DECODER_SETTINGS, byteFormat: "hex" as const, maxLength: 20 };
    const settingsByType = { "java.lang.String": { decoder: "sha256" as const } };

    const [{ params, returns }] = resolveTypes([string()], javaHook("concat", { decoderSettings, settingsByType }))!;

    const expected = { type: "java.lang.String", declaringClass: string(), settings: decoderSettings, settingsByType };
    expect(params).toEqual([{ ...expected, direction: "in" }]);
    expect(returns).toEqual(expected);
  });

  it("resolves only the declared overload, and none if it doesn't exist", () => {
    const resolve = (type: string) =>
      resolveTypes([string()], javaHook("indexOf", { params: [{ type, direction: "in" as const, settings: DEFAULT_DECODER_SETTINGS }] }));

    const hooks = resolve("int")!;

    expect(hooks).toHaveLength(1);
    expect(hooks[0].params![0].declaringClass!.$className).toBe("java.lang.String");
    expect(resolve("java.lang.Thread")).toBeNull();
  });

  it("resolves the overload without parameters for empty params", () => {
    const hooks = resolveTypes([Java.use("java.lang.Object")], javaHook("wait", { javaClass: "java.lang.Object", params: [] }))!;

    expect(hooks.map((hook) => [hook.params, hook.method.argumentTypes.length])).toEqual([[[], 0]]);
  });

  it("resolves declared params to the method itself, not to a bridge method with other return type", () => {
    // Its bridge methods return an AbstractStringBuilder or an Appendable.
    const params = [{ type: "java.lang.String", direction: "in" as const, settings: DEFAULT_DECODER_SETTINGS }];

    const hooks = resolveTypes([Java.use("java.lang.StringBuilder")], javaHook("append", { javaClass: "java.lang.StringBuilder", params }))!;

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
        return resolveTypes([javaClass], javaHook("send", { javaClass: javaClass.$className, params }))!.map((hook) => hook.params![0].type);
      });

      expect(resolved).toEqual(types.map((type) => [type]));
    } finally {
      (Java.classFactory as { loader: Java.Wrapper | null }).loader = loader;
    }
  });

  it("applies returns without params to every overload", () => {
    const returns = { ...DEFAULT_DECODER_SETTINGS, decoder: "hex" as const };

    const hooks = resolveTypes([string()], javaHook("indexOf", { returns }))!;

    expect(hooks).toHaveLength(string().indexOf.overloads.length);
    for (const hook of hooks) expect(hook.returns).toEqual({ type: "int", declaringClass: Java.use("java.lang.String"), settings: returns });
  });

  it("resolves an overload with nested classes written with '.', with the real types of the method", () => {
    const param = (type: string) => ({ type, direction: "in" as const, settings: DEFAULT_DECODER_SETTINGS });
    const resolve = (javaClass: string, method: string, type: string) =>
      resolveTypes([Java.use(javaClass)], javaHook(method, { javaClass, params: [param(type)] }))!;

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
        const hooks = resolveTypes([Java.use(javaClass)], javaHook(method, { javaClass, params })) ?? [];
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
      resolveTypes([string()], javaHook("concat", { params }));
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
      resolveTypes([string()], javaHook("indexOf", { params }));
      setFridaTypesInLogs(true);
      resolveTypes([string()], javaHook("indexOf", { params }));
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
      expect(resolveTypes([javaClass], javaHook("sen*", { javaClass: javaClass.$className }))).toBeNull();
      expect(warnSpy.mock.calls.map(([message]) => message)).toEqual([
        `Skipping hook for 'send' of '${javaClass.$className}': the app doesn't have the type of a parameter or of the return value`,
      ]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("skips the blocked overloads of a method", () => {
    const javaClass = Java.use("java.lang.Class");
    const hooks = resolveTypes([javaClass], javaHook("forName", { javaClass: "java.lang.Class" }))!;

    const paramTypes = hooks.map((hook) => hook.method.argumentTypes.map((t) => t.className).join(","));
    expect(paramTypes).not.toContain("java.lang.String");
    expect(paramTypes).toContain("java.lang.String,boolean,java.lang.ClassLoader");
    expect(hooks).toHaveLength(javaClass.forName.overloads.length - 1);
  });

  it("names the constructors `$init`", () => {
    const stringBuilder = Java.use("java.lang.StringBuilder");
    const hooks = resolveTypes([stringBuilder], javaHook("$init", { javaClass: "java.lang.StringBuilder" }))!;

    expect(hooks).toHaveLength(stringBuilder.$init.overloads.length);
    for (const hook of hooks) expect(hook.methodName).toBe("$init");
  });

  it("skips blocked constructors", () => {
    const warnSpy = spyOn(logger, "warn");
    const params = [{ type: "java.lang.String", direction: "in" as const, settings: DEFAULT_DECODER_SETTINGS }];

    const all = resolveTypes([string()], javaHook("$init"));
    const declared = resolveTypes([string()], javaHook("$init", { params }));
    warnSpy.mockRestore();

    expect(all).toBeNull();
    expect(declared).toBeNull();
  });

  it("returns null if the method doesn't exist in any of the classes", () => {
    expect(resolveTypes([string()], javaHook("doesNotExist"))).toBeNull();
  });

  it("resolves a '*' pattern to every overload of each matching method", () => {
    const hooks = resolveTypes([string()], javaHook("*ndexOf"))!;

    expect([...new Set(hooks.map((hook) => hook.methodName))].sort()).toEqual(["indexOf", "lastIndexOf"]);
    expect(hooks).toHaveLength(string().indexOf.overloads.length + string().lastIndexOf.overloads.length);
  });

  it("resolves the declared overload of the methods a '*' pattern matches, without warning about the others", () => {
    const warnSpy = spyOn(logger, "warn");
    const params = [{ type: "int", direction: "in" as const, settings: DEFAULT_DECODER_SETTINGS }];

    const hooks = resolveTypes([string()], javaHook("*", { params }))!;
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
    for (const declaration of [inClass, inClass, inClasses, inClasses]) expect(resolveTypes([string()], declaration)).toBeNull();
    // The subclasses of a class that has reported it already.
    expect(resolveMethodHooks({ types: [], subtypes: [], allTypes: [string()] }, javaHook("foo*"))).toBeNull();
    const messages = warnSpy.mock.calls.map(([message]) => message as string);
    warnSpy.mockRestore();

    expect(messages).toEqual([
      "Skipping hook for 'foo*': the class 'java.lang.String' has no method that matches it.",
      "Skipping hook for 'foo*': no class that matches 'java.lang.*' has a method that matches it.",
    ]);
  });

  it("matches a '*' pattern against the methods that the class has, also inherited ones, but not against those of java.lang.Object", () => {
    const [bundle, baseBundle] = ["android.os.Bundle", "android.os.BaseBundle"];

    const hooks = resolveTypes([Java.use(bundle)], javaHook("get*", { javaClass: bundle }))!;
    const holderOf = (name: string) => [
      ...new Set(hooks.filter(({ methodName }) => methodName === name).map(({ method }) => method.holder.$className)),
    ];

    expect(holderOf("getBundle")).toEqual([bundle]);
    expect(holderOf("getString")).toEqual([baseBundle]);
    expect(holderOf("getClass")).toEqual([]);
    expect(hooks.every(({ method, inheritedBy }) => (method.holder.$className === bundle) === (inheritedBy === undefined))).toBe(true);
    expect(resolveTypes([string()], javaHook("wait*"))).toBeNull();
    expect(resolveTypes([string()], javaHook("*"))!.map((hook) => hook.methodName)).not.toContain("$init");
  });

  describe("a function of Kotlin", () => {
    const [text, int, continuation] = ["java.lang.String", "int", "kotlin.coroutines.Continuation"];
    const method = (...argumentTypes: string[]) => ({ returnType: "java.lang.Object", argumentTypes, implementation: () => null });
    let api: Java.Wrapper;
    beforeAll(() => {
      api = registerTestClass({
        name: `frooky.test.KotlinApi${Date.now()}`,
        methods: {
          // login(UserId) and login(Count), whose values are a String and an int
          "login-a1B2c3D": [method(text)],
          "login-x9Y8z7W": [method(int)],
          // send(String) and send(UserId)
          send: [method(text)],
          "send-a1B2c3D": [method(text)],
          // suspend fun refresh(String), and next to it load(String)
          refresh: [method(text, continuation)],
          load: [method(text), method(text, continuation)],
          // suspend fun fetch(UserId)
          "fetch-a1B2c3D": [method(text, continuation)],
          // internal fun sign(String), and next to it sign(UserId) and sign(Int)
          sign$app_debug: [method(text)],
          "sign-a1B2c3D": [method(text)],
          sign: [method(int)],
        },
      });
    });

    const resolve = (name: string, ...types: string[] | [undefined]) => {
      const params =
        types[0] === undefined ? undefined : types.map((type) => ({ type: type!, direction: "in" as const, settings: DEFAULT_DECODER_SETTINGS }));
      const warnSpy = spyOn(logger, "warn");
      try {
        const hooks = resolveTypes([api], javaHook(name, { javaClass: api.$className, ...(params && { params }) })) ?? [];
        return {
          methods: hooks.map(({ methodName, method }) => `${methodName}(${method.argumentTypes.map((type) => type.className).join(", ")})`).sort(),
          params: hooks.map((hook) => hook.params!.map(({ type }) => type)),
          warnings: warnSpy.mock.calls.map(([message]) => message as string),
        };
      } finally {
        warnSpy.mockRestore();
      }
    };

    it("is found by its name without the hash, with all overloads", () => {
      expect(resolve("login", undefined)).toMatchObject({ methods: [`login-a1B2c3D(${text})`, `login-x9Y8z7W(${int})`], warnings: [] });
      expect(resolve("send", undefined)).toMatchObject({ methods: [`send(${text})`, `send-a1B2c3D(${text})`], warnings: [] });
      expect(resolve("login-a1B2c3D", undefined)).toMatchObject({ methods: [`login-a1B2c3D(${text})`], warnings: [] });
    });

    it("is selected by the types that its value classes hold, if no method with the exact name fits", () => {
      expect(resolve("login", int)).toMatchObject({ methods: [`login-x9Y8z7W(${int})`], warnings: [] });
      expect(resolve("send", text)).toMatchObject({ methods: [`send(${text})`], warnings: [] });
    });

    it("is found without the name of its module if it is `internal`", () => {
      const internal = `sign$app_debug(${text})`;
      expect(resolve("sign", undefined)).toMatchObject({
        methods: [`sign$app_debug(${text})`, `sign(${int})`, `sign-a1B2c3D(${text})`],
        warnings: [],
      });
      expect(resolve("sign", text)).toMatchObject({ methods: [internal], warnings: [] });
      expect(resolve("sign", int)).toMatchObject({ methods: [`sign(${int})`], warnings: [] });
      expect(resolve("sign$app_debug", undefined)).toMatchObject({ methods: [internal], warnings: [] });
    });

    it("is named with its hash in the warning if the types don't fit", () => {
      expect(resolve("fetch", "boolean")).toMatchObject({
        methods: [],
        warnings: ["Skipping overload for method 'fetch-a1B2c3D(boolean)'. The overload does not exist."],
      });
    });

    it("can leave out the Continuation of a `suspend` function, if no other overload fits", () => {
      const suspending = { methods: [`refresh(${text}, ${continuation})`], warnings: [] };
      expect(resolve("refresh", text)).toEqual({ ...suspending, params: [[text]] });
      expect(resolve("refresh", text, continuation)).toEqual({ ...suspending, params: [[text, continuation]] });
      expect(resolve("load", text)).toMatchObject({ methods: [`load(${text})`], warnings: [] });
      expect(resolve("fetch", text)).toMatchObject({ methods: [`fetch-a1B2c3D(${text}, ${continuation})`], warnings: [] });
    });
  });

  describe("a method the class inherits", () => {
    const use = (name: string) => Java.use(name);
    const declaration = (javaClass: string, method: string) => javaHook(method, { javaClass });

    it("is resolved as the method of the declaring class, to be recorded for instances of the hooked class only", () => {
      const infoSpy = spyOn(logger, "info");
      const hooks = resolveTypes([use("java.util.Stack")], declaration("java.util.Stack", "addElement"))!;
      const messages = infoSpy.mock.calls.map(([message]) => message as string);
      infoSpy.mockRestore();

      expect(hooks).toHaveLength(1);
      expect(hooks[0].method.holder.$className).toBe("java.util.Vector");
      expect(hooks[0].inheritedBy![0].$className).toBe("java.util.Stack");
      // the constants of `decoder: constant` are those of the hooked class
      expect(hooks[0].params![0].declaringClass!.$className).toBe("java.util.Stack");
      expect(messages).toContain(
        "'java.util.Stack' inherits 'addElement' from 'java.util.Vector'. Only the calls on instances of 'java.util.Stack' are recorded.",
      );
    });

    it("is resolved with its declared overload", () => {
      const params = [{ type: "java.lang.Object", name: "element", direction: "in" as const, settings: DEFAULT_DECODER_SETTINGS }];

      const hooks = resolveTypes([use("java.util.Stack")], { ...declaration("java.util.Stack", "addElement"), params })!;

      expect(hooks).toHaveLength(1);
      expect(hooks[0].inheritedBy![0].$className).toBe("java.util.Stack");
      expect(hooks[0].params![0]).toEqual({ ...params[0], declaringClass: Java.use("java.util.Stack") });
    });

    const overloadsOf = (hooks: JavaHook[] | null) =>
      (hooks ?? [])
        .map(({ method, inheritedBy }) => {
          const types = method.argumentTypes.map((type) => type.className).join(", ");
          return [`${method.holder.$className}.${method.methodName}(${types})`, inheritedBy?.[0].$className];
        })
        .sort(([a], [b]) => String(a).localeCompare(String(b)));

    it("is found next to the overloads that the class has itself, but not what the class overrides", () => {
      const [stream, filterStream] = ["java.io.BufferedInputStream", "java.io.FilterInputStream"];

      const hooks = resolveTypes([use(stream)], declaration(stream, "read"));

      // InputStream declares read() and read(byte[]) too.
      expect(overloadsOf(hooks)).toEqual([
        [`${stream}.read()`, undefined],
        [`${stream}.read([B, int, int)`, undefined],
        [`${filterStream}.read([B)`, stream],
      ]);
      const inherited = hooks!.find(({ inheritedBy }) => inheritedBy)!;
      expect([inherited.params![0], inherited.returns!].map(({ declaringClass }) => declaringClass!.$className)).toEqual([stream, stream]);
    });

    it("isn't found if it is private in the superclass", () => {
      const [editText, textView] = ["android.widget.EditText", "android.widget.TextView"];
      const privateOverload = ["java.lang.CharSequence", "android.widget.TextView$BufferType", "boolean", "int"];
      expect(use(textView).setText.overload(...privateOverload)).toBeDefined();

      const hooks = resolveTypes([use(editText)], declaration(editText, "setText"));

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
      const hooks = resolveTypes([use(stub)], declaration(stub, "inflate"));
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

      const byName = resolveTypes([use(stack)], declaration(stack, "elementAt"));
      const byParams = resolveTypes([use(stack)], { ...declaration(stack, "elementAt"), params });
      const messages = warnSpy.mock.calls.map(([message]) => message as string);
      warnSpy.mockRestore();

      expect([byName, byParams].map(overloadsOf)).toEqual(Array(2).fill([[`${vector}.elementAt(int)`, stack]]));
      expect(messages).toEqual([
        "Skipping hook for 'elementAt(java.lang.Object[], int)'. 'java.util.Stack' inherits this static method from 'java.util.Vector': hook it there with 'javaClass: java.util.Vector'.",
      ]);
    });

    it("is only hooked in the superclass if a class pattern matches this one too", () => {
      const classes = ["java.io.BufferedInputStream", "java.io.FilterInputStream"];

      const hooks = resolveTypes(classes.map(use), declaration("java.io.*InputStream", "read"));

      expect(overloadsOf(hooks).filter(([, inheritedBy]) => inheritedBy)).toEqual([]);
      expect(hooks!.map(({ method }) => method.holder.$className)).toContain("java.io.FilterInputStream");
    });

    it("has no `inheritedBy` if the class declares or overrides the method", () => {
      const declared = resolveTypes([use("java.util.Stack")], declaration("java.util.Stack", "push"))!;
      const overridden = resolveTypes([use("java.util.LinkedHashMap")], declaration("java.util.LinkedHashMap", "get"))!;

      expect(declared[0].inheritedBy).toBeUndefined();
      expect(overridden[0].inheritedBy).toBeUndefined();
      expect(overridden[0].method.holder.$className).toBe("java.util.LinkedHashMap");
    });

    it("is hooked once if a class pattern matches the declaring class too", () => {
      const hooks = resolveTypes([use("java.util.Vector"), use("java.util.Stack")], declaration("java.util.*", "addElement"))!;

      expect(hooks).toHaveLength(1);
      expect(hooks[0].method.holder.$className).toBe("java.util.Vector");
      expect(hooks[0].inheritedBy).toBeUndefined();
    });

    it("is skipped if the method of the declaring class is blocked", () => {
      const warnSpy = spyOn(logger, "warn");
      const hooks = resolveTypes([use("java.util.Stack")], declaration("java.util.Stack", "getClass"));
      const messages = warnSpy.mock.calls.map(([message]) => message as string);
      warnSpy.mockRestore();

      expect(hooks).toBeNull();
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain("Skipping hook for java method 'getClass' from class 'java.lang.Object':");
    });

    it("skips a static method, whose calls can't be told apart by an instance, naming the class to hook", () => {
      const warnSpy = spyOn(logger, "warn");
      const hooks = resolveTypes([use("android.os.HandlerThread")], declaration("android.os.HandlerThread", "currentThread"));
      const messages = warnSpy.mock.calls.map(([message]) => message as string);
      warnSpy.mockRestore();

      expect(hooks).toBeNull();
      expect(messages).toEqual([
        "Skipping hook for 'currentThread()'. 'android.os.HandlerThread' inherits this static method from 'java.lang.Thread': hook it there with 'javaClass: java.lang.Thread'.",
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
        (hook) => resolveTypes([use("java.io.BufferedInputStream")], hook) ?? [],
      );
      const messages = warnSpy.mock.calls.map(([message]) => message as string);
      warnSpy.mockRestore();

      expect(
        hooks.map((resolved) => [resolved.method.holder.$className, resolved.inheritedBy?.[0].$className, resolved.method.argumentTypes.length]),
      ).toEqual([
        ["java.io.FilterInputStream", "java.io.BufferedInputStream", 1],
        ["java.io.BufferedInputStream", undefined, 3],
      ]);
      expect(hooks[0].params![0].declaringClass!.$className).toBe("java.io.BufferedInputStream");
      expect(messages).toEqual(["Skipping overload for method 'read(java.lang.String)'. The overload does not exist."]);
    });
  });

  describe("the code of subclasses and implementations", () => {
    const use = (name: string) => Java.use(name);
    const targetsOf = (hooks: JavaHook[] | null) =>
      (hooks ?? []).map(({ method, inheritedBy }) => [
        `${method.holder.$className}.${method.methodName}`,
        inheritedBy?.map((type) => type.$className),
      ]);

    it("is hooked for the methods of an interface, also if an implementation inherits it from a class that isn't one", () => {
      const [getChars, builder, string, internal] = ["GetChars", "SpannableStringBuilder", "SpannableString", "SpannableStringInternal"].map(
        (name) => `android.text.${name}`,
      );

      const hooks = resolveTypes([use(getChars)], javaHook("getChars", { javaClass: getChars }), [use(builder), use(string)]);

      // Other objects of the superclass don't have the type of the hook file.
      expect(targetsOf(hooks)).toEqual([
        [`${builder}.getChars`, undefined],
        [`${internal}.getChars`, [getChars]],
      ]);
    });

    it("is hooked for a generic interface, with the type that the class has instead of Object", () => {
      const [comparable, uri] = ["java.lang.Comparable", "android.net.Uri"];

      const hooks = resolveTypes([use(comparable)], javaHook("compareTo", { javaClass: comparable }), [use(uri)]);

      expect(hooks!.map(({ params }) => params!.map(({ type }) => type))).toEqual([[uri]]);
    });

    it("is hooked for an abstract class, also for a method that only its interface declares", () => {
      const [base, child] = ["BaseKeyListener", "TextKeyListener"].map((name) => `android.text.method.${name}`);

      const hooks = resolveTypes([use(base)], javaHook("getInputType", { javaClass: base }), [use(child)]);

      expect(targetsOf(hooks)).toEqual([[`${child}.getInputType`, undefined]]);
    });

    it("is hooked for the methods that match a pattern, but not for other methods of the subclass", () => {
      const [base, child] = ["java.util.Dictionary", "java.util.Hashtable"];

      const hooks = resolveTypes([use(base)], javaHook("*s", { javaClass: base }), [use(child)]);

      // Hashtable also has equals() and entrySet(), and as a Map values().
      expect(targetsOf(hooks)).toEqual([
        [`${child}.keys`, undefined],
        [`${child}.elements`, undefined],
      ]);
    });

    it("is hooked once with all classes of a pattern that inherit it", () => {
      const classes = ["java.util.ArrayDeque", "java.util.PriorityQueue"];

      const hooks = resolveTypes(classes.map(use), javaHook("containsAll", { javaClass: "java.util.*" }));

      expect(targetsOf(hooks)).toEqual([["java.util.AbstractCollection.containsAll", classes]]);
      expect(hooks![0]).toMatchObject({ hookedClass: "java.util.*", isClassPattern: true });
    });

    // Of these, only AbstractMap is abstract. LinkedHashMap has a get() of its own, and inherits size().
    const [abstract, normal, child] = ["AbstractMap", "HashMap", "LinkedHashMap"].map((name) => `java.util.${name}`);
    const below = { [abstract]: [normal, child], [normal]: [child], [child]: [] };
    const resolveMap = (javaClass: string, method: string, includeSubclasses?: boolean) =>
      targetsOf(resolveTypes([use(javaClass)], javaHook(method, { javaClass, includeSubclasses }), below[javaClass].map(use)));

    it("isn't hooked for a class that isn't abstract, only its own code or the closest one that it inherits", () => {
      expect(resolveMap(normal, "get")).toEqual([[`${normal}.get`, undefined]]);
      expect(resolveMap(child, "get")).toEqual([[`${child}.get`, undefined]]);
      expect(resolveMap(child, "size")).toEqual([[`${normal}.size`, [child]]]);
    });

    it("is hooked with includeSubclasses, next to the code of the class", () => {
      expect(resolveMap(normal, "get", true)).toEqual([
        [`${normal}.get`, undefined],
        [`${child}.get`, undefined],
      ]);
      expect(resolveMap(normal, "size", true)).toEqual([[`${normal}.size`, undefined]]);
    });

    it("is hooked for every method of an abstract class, also one that has code there", () => {
      expect(resolveMap(abstract, "get")).toEqual([
        [`${abstract}.get`, undefined],
        [`${normal}.get`, undefined],
        [`${child}.get`, undefined],
      ]);
      expect(resolveMap(abstract, "entrySet")).toEqual([
        [`${normal}.entrySet`, undefined],
        [`${child}.entrySet`, undefined],
      ]);
    });

    it("can't be hooked for a default method that no class overrides, which a warning says once", () => {
      const warnSpy = spyOn(logger, "warn");
      const [iterator, scanner] = ["java.util.Iterator", "java.util.Scanner"].map((javaClass) => javaHook("forEachRemaining", { javaClass }));

      const hooks = [iterator, iterator, scanner].map((hook) => resolveTypes([use(hook.javaClass)], hook));
      const messages = warnSpy.mock.calls.map(([message]) => message as string);
      warnSpy.mockRestore();

      expect(hooks).toEqual([null, null, null]);
      const reason = "'forEachRemaining' is a default method of the interface 'java.util.Iterator', which frooky can't hook.";
      expect(messages).toEqual([`${reason} Only the calls on classes that override it are recorded.`, reason]);
    });
  });
});

describe("needsSubtypes()", () => {
  for (const [javaClass, method, expected, includeSubclasses] of [
    ["java.util.AbstractList", "get", true],
    ["java.util.AbstractList", "*", true],
    // Declared by its superclass, or by an interface of its superclass.
    ["java.util.AbstractList", "size", true],
    ["android.text.method.BaseKeyListener", "getInputType", true],
    // With code in the class or in a superclass.
    ["java.util.AbstractList", "add*", true],
    ["java.util.AbstractList", "toString", true],
    ["java.util.AbstractList", "missing", false],
    ["java.util.AbstractList", "$init", false],
    ["java.util.Stack", "push", false],
    ["java.util.Stack", "*", false],
    ["java.util.Stack", "push", true, true],
    ["java.util.Stack", "size", true, true],
    ["java.util.Stack", "$init", false, true],
    // No class can override a method that is final, static or private, or extend a final class.
    ["java.lang.Thread", "join", false, true],
    ["java.lang.Thread", "currentThread", false, true],
    ["java.lang.Thread", "exit", false, true],
    ["java.lang.Thread", "run", true, true],
    ["java.lang.String", "length", false, true],
    ["javax.net.ssl.X509TrustManager", "checkServerTrusted", true],
    ["javax.net.ssl.X509TrustManager", "$init", false],
    // A default method, of an interface and of a class that inherits it.
    ["java.util.Iterator", "forEachRemaining", true],
    ["java.util.Scanner", "forEachRemaining", false],
    ["java.lang.Object", "toString", false],
    ["java.lang.Object", "toString", false, true],
  ] as const) {
    it(`is ${expected} for ${method} of ${javaClass}${includeSubclasses ? " with includeSubclasses" : ""}`, () => {
      expect(needsSubtypes(Java.use(javaClass), javaHook(method, { javaClass, includeSubclasses }))).toBe(expected);
    });
  }
});
