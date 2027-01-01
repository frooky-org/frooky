import Java from "frida-java-bridge";
import { ownMethodNames } from "../java/javaTypes";
import { compiledNamesOf, hasHash, withCompiledNames } from "./kotlinMethods";

// Java.registerClass() writes a file, for which an app needs a folder of its own, and it changes the class loader.
function registerTestClass(name: string, methods: string[], superClass?: Java.Wrapper): Java.Wrapper {
  const { loader } = Java.classFactory;
  Java.classFactory.cacheDir = `/data/data/${Java.use("android.app.ActivityThread").currentPackageName()}/cache`;
  const method = { returnType: "void", argumentTypes: [], implementation: () => {} };
  if (superClass) (Java.classFactory as { loader: Java.Wrapper | null }).loader = superClass.class.getClassLoader();
  try {
    return Java.registerClass({
      name: `frooky.test.${name}${Date.now()}`,
      ...(superClass && { superClass }),
      methods: Object.fromEntries(methods.map((name) => [name, method])),
    });
  } finally {
    (Java.classFactory as { loader: Java.Wrapper | null }).loader = loader;
  }
}

describe("compiledNamesOf()", () => {
  it("finds the methods with a hash after the name, also those of a superclass", () => {
    const Base = registerTestClass("HashedBase", ["login-a1B2c3D"]);
    const Child = registerTestClass("HashedChild", ["login-_-9zZ0-", "logout-a1B2c3D", "login"], Base);

    expect([...compiledNamesOf(Child, "login")].sort()).toEqual(["login-_-9zZ0-", "login-a1B2c3D"]);
    expect(compiledNamesOf(Child, "logout")).toEqual(["logout-a1B2c3D"]);
    expect(compiledNamesOf(Base, "log")).toEqual([]);
  });

  it("finds the `internal` functions, which have the name of their module at the end, also after a hash", () => {
    const Base = registerTestClass("InternalBase", ["login$app_debug"]);
    const Child = registerTestClass("InternalChild", ["login-a1B2c3D$my_library", "logout$app_debug"], Base);

    expect([...compiledNamesOf(Child, "login")].sort()).toEqual(["login$app_debug", "login-a1B2c3D$my_library"]);
    expect(compiledNamesOf(Child, "logout")).toEqual(["logout$app_debug"]);
    expect(["login$app_debug", "login-a1B2c3D$my_library", "login-a1B2c3D"].map(hasHash)).toEqual([false, true, true]);
  });

  it("leaves out the methods with a `$` that the compiler writes for itself", () => {
    // Classes of Kotlin in the app.
    const [Job, Channel] = ["JobSupport", "channels.BufferedChannel"].map((name) => Java.use(`kotlinx.coroutines.${name}`));

    expect(compiledNamesOf(Job, "makeCompletingOnce")).toEqual(["makeCompletingOnce$kotlinx_coroutines_core"]);
    expect(ownMethodNames(Channel)).toContain("send$suspendImpl");
    expect(compiledNamesOf(Channel, "send")).toEqual([]);

    // For the calls that leave out an argument.
    const Strings = Java.use("kotlin.text.StringsKt__StringsKt");
    expect(ownMethodNames(Strings)).toContain("split$default");
    expect(compiledNamesOf(Strings, "split")).toEqual([]);
  });

  it("leaves out the other names that the compiler gives a method", () => {
    const type = registerTestClass("Unhashed", ["login-impl", "login$lambda$0", "login-a1B2c3D$app_debug$default", "login-a1B2c3D4"]);

    expect(compiledNamesOf(type, "login")).toEqual([]);
  });

  it("finds none in a class of Android", () => {
    expect(compiledNamesOf(Java.use("java.lang.String"), "indexOf")).toEqual([]);
  });
});

describe("withCompiledNames()", () => {
  it("adds patterns to a name, but not to a pattern", () => {
    expect([withCompiledNames("login"), withCompiledNames("log*")]).toEqual([["login", "login-*", "login$*"], ["log*"]]);
  });
});
