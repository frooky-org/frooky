import Java from "frida-java-bridge";
import type { Layout } from "./artReferences";
import { findLayout, isJavaReference, prepareReferences, withoutWrongParts } from "./artReferences";
import { resolveArtMethod } from "./javaBridgeWorkarounds";
import type { JniEnv } from "./jni";
import { inLocalFrame, readJavaString, withWeakReference } from "./jni";

const jniEnv = (): JniEnv => Java.vm.getEnv();
const STRING = "java/lang/String";

function stackPointer(): NativePointer {
  let sp = NULL;
  const callback = new NativeCallback(
    function () {
      ({ sp } = this.context);
    },
    "void",
    [],
  );
  new NativeFunction(callback, "void", [])();
  return sp;
}

describe("withoutWrongParts()", () => {
  const partsOf = ({ localTables, threadEnv, globals, weakGlobals }: Layout) =>
    Object.entries({ localTables, threadEnv, globals, weakGlobals }).flatMap(([name, part]) => (part === undefined ? [] : [name]));
  const ALL = ["localTables", "threadEnv", "globals", "weakGlobals"];

  it("keeps all parts of the builds of ART that frooky is tested with", () => {
    expect(partsOf(withoutWrongParts(findLayout()))).toEqual(ALL);
  });

  it("leaves out each part that doesn't fit other references, and only this one", () => {
    const found = findLayout();
    const { localTables, threadEnv, globals, weakGlobals } = found as Required<Layout>;
    const wrong: [string, Partial<Layout>][] = [8, -8].flatMap((by) => [
      ["localTables", { localTables: localTables + by }],
      ["threadEnv", { threadEnv: threadEnv + by }],
      ["globals", { globals: { ...globals, entries: globals.entries.add(by) } }],
      ["weakGlobals", { weakGlobals: { ...weakGlobals, entries: weakGlobals.entries.add(by) } }],
    ]);
    wrong.push(["globals", { globals: { ...globals, serialBits: globals.serialBits - 1 } }]);

    for (const [name, part] of wrong) {
      expect([name, partsOf(withoutWrongParts({ ...found, ...part }))]).toEqual([name, ALL.filter((other) => other !== name)]);
    }
  });
});

describe("isJavaReference()", () => {
  beforeAll(() => prepareReferences());

  it("accepts every kind of reference", () => {
    inLocalFrame(() => {
      const env = jniEnv();
      const local = env.newStringUtf("text");
      const global = env.newGlobalRef(local);
      try {
        const accepted = (jniName?: string) => ({
          local: isJavaReference(local, jniName),
          global: isJavaReference(global, jniName),
          weak: withWeakReference(local, (weak) => isJavaReference(weak, jniName)),
        });
        expect(accepted()).toEqual({ local: true, global: true, weak: true });
        expect(accepted(STRING)).toEqual({ local: true, global: true, weak: true });
        expect(accepted("[B")).toEqual({ local: false, global: false, weak: false });
      } finally {
        env.deleteGlobalRef(global);
      }
    });
  });

  it("accepts the arguments that Java passes to a native method, and its class", () => {
    const getStringUTFChars = jniEnv()
      .handle.readPointer()
      .add(169 * Process.pointerSize)
      .readPointer();
    const arguments_: { kind: number; isObject: boolean; isString: boolean; isBytes: boolean }[] = [];
    const listener = Interceptor.attach(getStringUTFChars, (args) => {
      const string = args[1];
      const [isObject, isString, isBytes] = [undefined, STRING, "[B"].map((jniName) => isJavaReference(string, jniName));
      arguments_.push({ kind: Number(string.and(3)), isObject, isString, isBytes });
    });
    try {
      Java.use("android.util.Log").i("frooky", "text");
    } finally {
      listener.detach();
    }
    expect(arguments_).toContainEqual({ kind: 0, isObject: true, isString: true, isBytes: false });
    // An ArtMethod starts with its class.
    const artMethod = resolveArtMethod(Java.use("java.lang.Math").abs.overload("int"))!;
    expect([isJavaReference(artMethod), isJavaReference(artMethod, STRING)]).toEqual([true, false]);
  });

  it("accepts each of many local references", () => {
    inLocalFrame(() => {
      const strings = [...Array(2000).keys()].map((i) => jniEnv().newStringUtf(`text ${i}`));
      expect(strings.filter((string) => !isJavaReference(string, STRING))).toEqual([]);
    });
  });

  it("accepts each of many new references during a garbage collection", () => {
    const runtime = Java.use("dalvik.system.VMRuntime").getRuntime();
    for (let round = 0; round < 10; round++) {
      inLocalFrame(() => {
        const strings = [...Array(2000).keys()].map((i) => jniEnv().newStringUtf(`text ${i}`));
        runtime.requestConcurrentGC();
        expect(strings.filter((string) => !isJavaReference(string, STRING) || !isJavaReference(string))).toEqual([]);
        expect(strings.every((string, i) => readJavaString(string, 20) === `text ${i}`)).toBe(true);
      });
    }
  });

  it("accepts objects of the app, arrays and classes", () => {
    inLocalFrame(() => {
      const objects = [Java.use("java.util.ArrayList").$new().$h, jniEnv().newByteArray(0), jniEnv().findClass("java/util/ArrayList")];
      expect(objects.map((object) => isJavaReference(object))).toEqual([true, true, true]);
      expect(isJavaReference(objects[1], "[B")).toBe(true);
    });
  });

  it("rejects integers of any size", () => {
    const accepted = [...Array(4096).keys()]
      .map((i) => ptr(i))
      .filter((value) => isJavaReference(value) && Number(value) % 4 !== 2 && Number(value) % 4 !== 3);
    expect(accepted).toEqual([]);
    for (const value of ["0xffffffff", "0x7ffffffe", "0xffffffffffffffff", "0x8000000000000001"]) expect(isJavaReference(ptr(value))).toBe(false);
  });

  it("rejects the addresses of memory, code and stack", () => {
    const addresses = [
      Memory.allocUtf8String("http://example.com"),
      Memory.alloc(8),
      Module.getGlobalExportByName("open"),
      stackPointer(),
      ptr(4096),
    ];
    for (const address of addresses) {
      for (let offset = 0; offset < 4; offset++) expect([address, offset, isJavaReference(address.add(offset))]).toEqual([address, offset, false]);
    }
  });

  it("rejects a text at any address, whose characters can be an address of the boot image", () => {
    inLocalFrame(() => {
      const classAddress = jniEnv().findClass(STRING).and(ptr(3).not()).readU32();
      const buffer = Memory.alloc(16);
      for (let address = classAddress - 512; address < classAddress + 512; address += 4) {
        buffer.writeU32(address);
        expect([address, isJavaReference(buffer, STRING), isJavaReference(buffer.or(1)), isJavaReference(buffer.or(1), STRING)]).toEqual([
          address,
          false,
          false,
          false,
        ]);
      }
    });
  });

  it("rejects a deleted reference", () => {
    inLocalFrame(() => {
      const env = jniEnv();
      const global = env.newGlobalRef(env.newStringUtf("text"));
      env.deleteGlobalRef(global);
      expect(isJavaReference(global)).toBe(false);
    });
  });

  it("rejects a weak reference whose object is gone", async () => {
    const env = jniEnv();
    const deleteWeakGlobalRef = new NativeFunction(
      env.handle
        .readPointer()
        .add(227 * Process.pointerSize)
        .readPointer(),
      "void",
      ["pointer", "pointer"],
    );
    const newWeakGlobalRef = new NativeFunction(
      env.handle
        .readPointer()
        .add(226 * Process.pointerSize)
        .readPointer(),
      "pointer",
      ["pointer", "pointer"],
    );
    const weak = inLocalFrame(() => newWeakGlobalRef(env.handle, env.newStringUtf("text")));
    try {
      for (let i = 0; i < 20 && isJavaReference(weak); i++) {
        Java.use("java.lang.Runtime").getRuntime().gc();
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(isJavaReference(weak)).toBe(false);
    } finally {
      deleteWeakGlobalRef(env.handle, weak);
    }
  });

  it("accepts references while the garbage collector moves their objects", () => {
    let isCollecting = true;
    const collect = new NativeCallback(
      () => {
        Java.perform(() => {
          while (isCollecting) Java.use("java.lang.Runtime").getRuntime().gc();
        });
        return NULL;
      },
      "pointer",
      ["pointer"],
    );
    const pthreadCreate = new NativeFunction(Module.getGlobalExportByName("pthread_create"), "int", ["pointer", "pointer", "pointer", "pointer"]);
    const pthreadJoin = new NativeFunction(Module.getGlobalExportByName("pthread_join"), "int", ["pointer", "pointer"]);
    const thread = Memory.alloc(Process.pointerSize);
    inLocalFrame(() => {
      const strings = [...Array(10).keys()].map((i) => jniEnv().newStringUtf(`text ${i}`));
      pthreadCreate(thread, NULL, collect, NULL);
      try {
        for (let i = 0; i < 2000; i++) expect(strings.filter((string) => !isJavaReference(string, STRING))).toEqual([]);
      } finally {
        isCollecting = false;
      }
    });
    pthreadJoin(thread.readPointer(), NULL);
  });
});
