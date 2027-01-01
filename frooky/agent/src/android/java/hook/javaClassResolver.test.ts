import Java from "frida-java-bridge";
import type { AgentContext } from "../../../shared/hook/agentContext";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../../shared/defaultValues";
import type { JavaHookDeclaration } from "../../../shared/hook/hookDeclaration";
import type { Resolution } from "../../../shared/hook/hookManager";
import { isWaiting } from "../../../shared/hook/hookManager";
import type { PlatformStackTrace } from "../../../shared/platformStackTrace";
import type { ClassLookup, FoundClasses } from "./javaClassResolver";
import { JavaClassResolver } from "./javaClassResolver";
import { JavaHookManager } from "./javaHookManager";

// Java.registerClass() writes a file, for which an app needs a folder of its own, and it changes the class loader.
function registerTestClass(spec: Java.ClassSpec): Java.Wrapper {
  const { loader } = Java.classFactory;
  Java.classFactory.cacheDir = `/data/data/${Java.use("android.app.ActivityThread").currentPackageName()}/cache`;
  const testClass = Java.registerClass(spec);
  (Java.classFactory as { loader: Java.Wrapper | null }).loader = loader;
  return testClass;
}

// prepareDetach() waits this long at least. In a test, hardly any thread of the app calls what it hooks.
const IDLE_MS = 100;
const createTestHookManager = (stackTrace: PlatformStackTrace, agent: AgentContext) => new JavaHookManager(stackTrace, agent, IDLE_MS);
const stackTrace: PlatformStackTrace = { build: () => ({ java: [], native: [] }) };
const frookyAgent = {} as AgentContext;

function javaHook(javaClass: string, method: string, classLoader?: string): JavaHookDeclaration {
  return { javaClass, method, classLoader, hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS };
}

async function eventually<T>(resolution: Resolution<T>): Promise<T> {
  const result = await resolution;
  return isWaiting(result) ? result.waiting : result;
}

function runOnJavaThread(name: string, body: () => void): { thread: Java.Wrapper; error: () => unknown } {
  let caught: unknown;
  const Runnable = registerTestClass({
    name,
    implements: [Java.use("java.lang.Runnable")],
    methods: {
      run: {
        returnType: "void",
        argumentTypes: [],
        implementation: () => {
          try {
            body();
          } catch (e) {
            caught = e;
          }
        },
      },
    },
  });
  const thread = Java.use("java.lang.Thread").$new(Runnable.$new());
  thread.start();
  return { thread, error: () => caught };
}

describe("JavaClassResolver", () => {
  it("lists the classes of a class loader of which the app has closed one file", () => {
    const apk = String(Java.use("android.app.ActivityThread").currentApplication().getPackageCodePath());
    const newLoader = Java.use("dalvik.system.PathClassLoader").$new.overload("java.lang.String", "java.lang.ClassLoader");
    const loader = newLoader.call(Java.use("dalvik.system.PathClassLoader"), `${apk}:${apk}`, null) as unknown as Java.Wrapper;
    const resolver = new JavaClassResolver(
      () => {},
      () => Promise.resolve(),
    ) as unknown as { classNamesOf(loader: Java.Wrapper): string[] };
    const inBothFiles = resolver.classNamesOf(loader);

    const baseDexClassLoader = Java.use("dalvik.system.BaseDexClassLoader");
    Java.cast(loader, baseDexClassLoader).pathList.value.dexElements.value[0].dexFile.value.close();

    expect(inBothFiles.length).toBeGreaterThan(100);
    expect(resolver.classNamesOf(loader)).toEqual(inBothFiles.slice(inBothFiles.length / 2));
  });

  it("finds nested classes written with '.' and prefers the name as written", async () => {
    const suffix = `${Date.now()}n`;
    const outer = `com.frooky.test.Outer${suffix}`;
    const methods = { greet: { returnType: "java.lang.String", argumentTypes: [], implementation: () => "hi" } };
    registerTestClass({ name: `${outer}$Both`, methods });
    registerTestClass({ name: `${outer}.Both`, methods });
    const manager = createTestHookManager(stackTrace, frookyAgent);

    const resolvedName = async (javaClass: string, method: string) => {
      const [resolution] = await manager.resolveHooks([javaHook(javaClass, method)]);
      return String((await eventually(resolution))![0].method.holder.$className);
    };
    try {
      expect(await resolvedName("android.security.keystore.KeyGenParameterSpec.Builder", "build")).toBe(
        "android.security.keystore.KeyGenParameterSpec$Builder",
      );
      expect(await resolvedName("android.security.keystore.KeyGenParameterSpec$Builder", "build")).toBe(
        "android.security.keystore.KeyGenParameterSpec$Builder",
      );
      expect(await resolvedName(`${outer}.Both`, "greet")).toBe(`${outer}.Both`);
    } finally {
      await manager.prepareDetach();
    }
  });

  describe("the subclasses of a class", () => {
    async function find(lookup: Partial<ClassLookup> & { javaClass: string }): Promise<Record<keyof FoundClasses, string[]>> {
      const found: Record<keyof FoundClasses, string[]> = { types: [], subtypes: [], allTypes: [] };
      const resolver = new JavaClassResolver(
        () => {},
        () => Promise.resolve(),
      );
      await new Promise<void>((markWaiting) => {
        const onFound = (classes: FoundClasses) => {
          for (const key of Object.keys(found) as (keyof FoundClasses)[])
            found[key].push(...classes[key].map(({ $className }) => String($className)));
        };
        resolver.watch({ methodNames: ["*"], needsSubtypes: () => true, ...lookup }, { onFound, markWaiting });
      });
      return found;
    }

    it("are found next to the class, of one class or of a pattern", async () => {
      const verifiers = await find({ javaClass: "javax.net.ssl.X509TrustManager" });
      const clients = await find({ javaClass: "android.webkit.Web*Client", methodNames: ["on*"] });

      expect(verifiers.types).toEqual(["javax.net.ssl.X509TrustManager"]);
      expect(verifiers.subtypes).toContain("com.android.org.conscrypt.TrustManagerImpl");
      expect(verifiers.subtypes).not.toContain("javax.net.ssl.X509TrustManager");
      expect(clients.types).toContain("android.webkit.WebViewClient");
      expect(clients.subtypes).not.toContain("android.webkit.WebViewClient");
    });

    it("are only those that can have code for one of the methods", async () => {
      const { subtypes } = await find({ javaClass: "javax.net.ssl.X509TrustManager", methodNames: ["methodThatNoClassHas"] });

      expect(subtypes).toEqual([]);
    });

    it("are looked for without the class itself if this one is known already", async () => {
      const knownType = Java.use("java.util.AbstractList");

      const { types, subtypes, allTypes } = await find({ javaClass: "java.util.AbstractList", knownType, methodNames: ["get"] });

      expect(types).toEqual([]);
      expect(allTypes).toEqual(["java.util.AbstractList"]);
      expect(subtypes).toContain("java.util.ArrayList");
    });

    it("aren't looked for if none can have code of its own", async () => {
      expect(await find({ javaClass: "java.lang.Objec*", needsSubtypes: () => false })).toEqual({
        types: ["java.lang.Object"],
        subtypes: [],
        allTypes: ["java.lang.Object"],
      });
    });
  });

  it("finds a nested class and class loader written with '.' once the class loader loads the class", async () => {
    const suffix = `${Date.now()}l`;
    const targetName = `com.frooky.test.Late${suffix}$Target`;
    const loaderName = `com.frooky.test.Plugins${suffix}$Loader`;
    const target = registerTestClass({
      name: targetName,
      methods: { greet: { returnType: "java.lang.String", argumentTypes: [], implementation: () => "hi" } },
    });
    const Loader = registerTestClass({
      name: loaderName,
      superClass: Java.use("java.lang.ClassLoader"),
      methods: {
        loadClass: [
          {
            returnType: "java.lang.Class",
            argumentTypes: ["java.lang.String"],
            implementation: (name: string) => (name === targetName ? target.class : null),
          },
        ],
      },
    });
    const manager = createTestHookManager(stackTrace, frookyAgent);
    try {
      const [resolution] = await manager.resolveHooks([javaHook(targetName.replace("$", "."), "greet", loaderName.replace("$", "."))]);
      expect(isWaiting(await resolution)).toBe(true);
      Loader.$new().loadClass(targetName);

      const resolved = await eventually(resolution);
      expect(resolved![0].method.holder.$className).toBe(targetName);
    } finally {
      await manager.prepareDetach();
    }
  });

  it("resolves onLoadClass on another thread while the current thread is inside use()", async () => {
    const suffix = `${Date.now()}a`;
    const slowName = `com.frooky.test.SlowClass${suffix}`;
    const targetName = `com.frooky.test.FastTarget${suffix}`;
    const CountDownLatch = Java.use("java.util.concurrent.CountDownLatch");
    const TimeUnit = Java.use("java.util.concurrent.TimeUnit");
    const enteredUse = CountDownLatch.$new(1);
    const workerDone = CountDownLatch.$new(1);
    let slowCalls = 0;

    const target = registerTestClass({
      name: targetName,
      methods: { greet: { returnType: "java.lang.String", argumentTypes: [], implementation: () => "hi" } },
    });
    // blocks inside loadClass(slowName) when PathClassLoader delegates to its parent during onNewLoader()
    const BlockingLoader = registerTestClass({
      name: `com.frooky.test.BlockingLoadTrigger${suffix}`,
      superClass: Java.use("java.lang.ClassLoader"),
      methods: {
        loadClass: [
          {
            returnType: "java.lang.Class",
            argumentTypes: ["java.lang.String", "boolean"],
            implementation: (name: string) => {
              if (name === slowName) {
                slowCalls++;
                enteredUse.countDown();
                workerDone.await(5, TimeUnit.SECONDS.value);
              }
              return null;
            },
          },
        ],
      },
    });
    const PluginLoader = registerTestClass({
      name: `com.frooky.test.ConcurrentPluginLoader${suffix}`,
      superClass: Java.use("java.lang.ClassLoader"),
      methods: {
        loadClass: [
          {
            returnType: "java.lang.Class",
            argumentTypes: ["java.lang.String"],
            implementation: (name: string) => (name === targetName ? target.class : null),
          },
        ],
      },
    });
    const manager = createTestHookManager(stackTrace, frookyAgent);

    try {
      const [targetResolution, slowResolution] = await manager.resolveHooks([
        javaHook(targetName, "greet", PluginLoader.$className),
        javaHook(slowName, "greet"),
      ]);
      expect(isWaiting(await targetResolution)).toBe(true);
      expect(isWaiting(await slowResolution)).toBe(true);

      const worker = runOnJavaThread(`com.frooky.test.LoadClassWorker${suffix}`, () => {
        try {
          if (enteredUse.await(5, TimeUnit.SECONDS.value)) {
            PluginLoader.$new().loadClass(targetName);
          }
        } finally {
          workerDone.countDown();
        }
      });

      // creating PathClassLoader enters onNewLoader() -> use(slowName, loader), delegating to BlockingLoader
      Java.use("dalvik.system.PathClassLoader").$new("", BlockingLoader.$new());
      worker.thread.join(5000);
      expect(worker.error()).toBeUndefined();
      expect(slowCalls).toBeGreaterThan(0);

      const resolved = await eventually(targetResolution);
      expect(resolved![0].method.holder.$className).toBe(targetName);
    } finally {
      workerDone.countDown();
      await manager.prepareDetach();
    }
  });

  it("resolves onNewLoader on another thread while the current thread is inside use()", async () => {
    const suffix = `${Date.now()}b`;
    const slowName = `com.frooky.test.SlowForDex${suffix}`;
    const targetName = `com.frooky.test.DexTarget${suffix}`;
    const missingName = `com.frooky.test.ProvidedByLateDex${suffix}`;
    const CountDownLatch = Java.use("java.util.concurrent.CountDownLatch");
    const TimeUnit = Java.use("java.util.concurrent.TimeUnit");
    const enteredUse = CountDownLatch.$new(1);
    const workerDone = CountDownLatch.$new(1);
    let slowCalls = 0;

    const target = registerTestClass({
      name: targetName,
      methods: { greet: { returnType: "java.lang.String", argumentTypes: [], implementation: () => "hi" } },
    });
    const BlockingLoader = registerTestClass({
      name: `com.frooky.test.BlockingDexTrigger${suffix}`,
      superClass: Java.use("java.lang.ClassLoader"),
      methods: {
        loadClass: [
          {
            returnType: "java.lang.Class",
            argumentTypes: ["java.lang.String", "boolean"],
            implementation: (name: string) => {
              if (name === slowName) {
                slowCalls++;
                enteredUse.countDown();
                workerDone.await(5, TimeUnit.SECONDS.value);
              }
              return null;
            },
          },
        ],
      },
    });
    const LateParent = registerTestClass({
      name: `com.frooky.test.LateDexParent${suffix}`,
      superClass: Java.use("java.lang.ClassLoader"),
      methods: {
        loadClass: [
          {
            returnType: "java.lang.Class",
            argumentTypes: ["java.lang.String", "boolean"],
            implementation: (name: string) => (name === missingName ? target.class : null),
          },
        ],
      },
    });
    const manager = createTestHookManager(stackTrace, frookyAgent);

    try {
      const [targetResolution, slowResolution] = await manager.resolveHooks([javaHook(missingName, "greet"), javaHook(slowName, "greet")]);
      expect(isWaiting(await targetResolution)).toBe(true);
      expect(isWaiting(await slowResolution)).toBe(true);

      const worker = runOnJavaThread(`com.frooky.test.NewLoaderWorker${suffix}`, () => {
        try {
          if (enteredUse.await(5, TimeUnit.SECONDS.value)) {
            Java.use("dalvik.system.PathClassLoader").$new("", LateParent.$new());
          }
        } finally {
          workerDone.countDown();
        }
      });

      // creating PathClassLoader enters onNewLoader() -> use(slowName, loader), delegating to BlockingLoader
      Java.use("dalvik.system.PathClassLoader").$new("", BlockingLoader.$new());
      worker.thread.join(5000);
      expect(worker.error()).toBeUndefined();
      expect(slowCalls).toBeGreaterThan(0);

      const resolved = await eventually(targetResolution);
      expect(resolved![0].method.holder.$className).toBe(missingName);
    } finally {
      workerDone.countDown();
      await manager.prepareDetach();
    }
  });
});
