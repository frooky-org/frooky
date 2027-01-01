import Java from "frida-java-bridge";
import { javaSetValue } from "./javaSetValue";
import { SetNotSupported } from "../../../shared/hook/setValue";
import type { AgentContext } from "../../../shared/hook/agentContext";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../../shared/defaultValues";
import type { DecoderSettings } from "../../../shared/frookySettings";
import type { JavaHookDeclaration } from "../../../shared/hook/hookDeclaration";
import type { Resolution } from "../../../shared/hook/hookManager";
import { isWaiting } from "../../../shared/hook/hookManager";
import type { InputParam } from "../../../shared/input/inputDecodableTypes";
import { normalizeInputParams } from "../../../shared/input/inputDecodableTypes";
import { logger } from "../../../shared/logger";
import type { PlatformStackTrace } from "../../../shared/platformStackTrace";
import type { JavaHook } from "./javaHook";
import type { JavaHookEvent } from "./javaHookEvent";
import { JavaHookManager } from "./javaHookManager";

function typeOf(className: string, method: string, ...overload: string[]): { returnType: Java.Type; argumentTypes: Java.Type[] } {
  const wrapper = Java.use(className) as unknown as Record<string, { overload: (...args: string[]) => Java.Method }>;
  const resolved = wrapper[method].overload(...overload);
  return { returnType: resolved.returnType, argumentTypes: resolved.argumentTypes };
}

// A type that only names the VM signature, for array types that no convenient method of the platform returns.
function vmType(name: string): Java.Type {
  return { name, isCompatible: () => true } as unknown as Java.Type;
}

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

// A class of this test only, so that hooking its methods can't disturb the app. Registered on first use, because
// registerTestClass() needs the app's cache directory, which isn't there while the test file loads.
let echoClassCache: Java.Wrapper | undefined;

function echo(): Java.Wrapper {
  return (echoClassCache ??= registerTestClass({
    name: `com.frooky.test.SetEcho${Date.now()}`,
    methods: {
      echoInt: { returnType: "int", argumentTypes: ["int"], implementation: (value: number) => value },
      echoString: {
        returnType: "java.lang.String",
        argumentTypes: ["java.lang.String"],
        implementation: (value: unknown) => value,
      },
      echoBytes: { returnType: "[B", argumentTypes: ["[B"], implementation: (value: unknown) => value },
      echoSecond: { returnType: "int", argumentTypes: ["[B", "int"], implementation: (_: unknown, value: number) => value },
    },
  }));
}

let echoInstanceCache: Java.Wrapper | undefined;

function instance(): Java.Wrapper {
  return (echoInstanceCache ??= echo().$new());
}

async function resultOf<T>(resolution: Resolution<T>): Promise<T> {
  const result = await resolution;
  if (isWaiting(result)) throw new Error("expected the hook to resolve at once");
  return result;
}

function setup() {
  const events: JavaHookEvent[] = [];
  const agent = { addEventToLog: (event: JavaHookEvent) => events.push(event) } as unknown as AgentContext;
  const manager = createTestHookManager(stackTrace, agent);

  async function hook(method: string, params?: InputParam[], returns?: DecoderSettings): Promise<JavaHook[]> {
    const declaration: JavaHookDeclaration = {
      javaClass: String(echo().$className),
      method,
      hookSettings: DEFAULT_HOOK_SETTINGS,
      decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
      ...(params && { params: normalizeInputParams(params) }),
      ...(returns && { returns }),
    };
    const [resolution] = await manager.resolveHooks([declaration]);
    const hooks = (await resultOf(resolution)) as JavaHook[];
    manager.registerHooks(hooks);
    return hooks;
  }

  return { manager, events, hook };
}

describe("javaSetValue()", () => {
  const intType = typeOf("java.lang.Integer", "parseInt", "java.lang.String").returnType;
  const stringType = typeOf("java.lang.Integer", "parseInt", "java.lang.String").argumentTypes[0];
  const booleanType = typeOf("java.lang.Boolean", "parseBoolean", "java.lang.String").returnType;
  const doubleType = typeOf("java.lang.Double", "parseDouble", "java.lang.String").returnType;
  const byteArrayType = typeOf("java.lang.String", "getBytes").returnType;
  const stringArrayType = typeOf("java.lang.String", "split", "java.lang.String").returnType;

  it("sets an int", () => {
    expect(javaSetValue(intType, 42)).toBe(42);
    expect(javaSetValue(intType, -1)).toBe(-1);
  });

  it("rejects an int that isn't a whole number in range", () => {
    expect(() => javaSetValue(intType, 1.5)).toThrow("needs a whole number");
    expect(() => javaSetValue(intType, 2147483648)).toThrow("out of the range");
    expect(() => javaSetValue(intType, "42")).toThrow("needs a number");
  });

  it("sets a boolean", () => {
    expect(javaSetValue(booleanType, false)).toBe(false);
    expect(() => javaSetValue(booleanType, 0)).toThrow("needs true or false");
  });

  it("sets a double", () => {
    expect(javaSetValue(doubleType, 0.5)).toBe(0.5);
    expect(javaSetValue(doubleType, 2)).toBe(2);
  });

  it("sets a string", () => {
    expect(String(javaSetValue(stringType, "patched"))).toBe("patched");
    expect(() => javaSetValue(stringType, 7)).toThrow("needs a string");
  });

  it("sets null for an object, but not for a primitive", () => {
    expect(javaSetValue(stringType, null)).toBeNull();
    expect(() => javaSetValue(intType, null)).toThrow("can't be null");
  });

  it("sets a byte array from hex", () => {
    const bytes = javaSetValue(byteArrayType, { hex: "00112233" }) as number[];
    expect(Array.from(bytes)).toEqual([0, 17, 34, 51]);
  });

  it("sets a byte array from base64, with signed bytes", () => {
    const bytes = javaSetValue(byteArrayType, { base64: "AAHq" }) as number[];
    expect(Array.from(bytes)).toEqual([0, 1, -22]);
  });

  it("accepts hex with a 0x or x prefix", () => {
    expect(Array.from(javaSetValue(byteArrayType, { hex: "0x0f23" }) as number[])).toEqual([15, 35]);
    expect(Array.from(javaSetValue(byteArrayType, { hex: "x0234" }) as number[])).toEqual([2, 52]);
  });

  it("rejects hex that isn't whole bytes", () => {
    expect(() => javaSetValue(byteArrayType, { hex: "001" })).toThrow("odd number of digits");
    expect(() => javaSetValue(byteArrayType, { hex: "00zz" })).toThrow("isn't a hex digit");
  });

  it("sets a byte array from a list", () => {
    const bytes = javaSetValue(byteArrayType, [1, -2, 3]) as number[];
    expect(Array.from(bytes)).toEqual([1, -2, 3]);
  });

  it("sets an int array", () => {
    const values = javaSetValue(vmType("[I"), [1, 2, 3]) as number[];
    expect(Array.from(values)).toEqual([1, 2, 3]);
  });

  it("sets a string array", () => {
    const values = javaSetValue(stringArrayType, ["a", "b"]) as string[];
    expect(Array.from(values, String)).toEqual(["a", "b"]);
  });

  it("sets a nested int array", () => {
    const values = javaSetValue(vmType("[[I"), [[1, 2], [3]]) as number[][];
    expect(Array.from(values, (row) => Array.from(row))).toEqual([[1, 2], [3]]);
  });

  it("sets a map of strings", () => {
    const map = javaSetValue(vmType("Ljava/util/Map;"), { Host: "example.org" }) as Java.Wrapper;
    expect(String(map.get(Java.use("java.lang.String").$new("Host")))).toBe("example.org");
  });

  it("reports a class it can't build", () => {
    const fileType = typeOf("java.io.File", "getName").returnType;
    expect(() => javaSetValue(vmType("Ljava/io/File;"), "/tmp/x")).toThrow(SetNotSupported);
    expect(() => javaSetValue(vmType("Ljava/io/File;"), "/tmp/x")).toThrow("can't build an object of this class");
    expect(fileType.name).toBe("Ljava/lang/String;");
  });

  it("reports a value that doesn't fit the declared type", () => {
    expect(() => javaSetValue(byteArrayType, "text")).toThrow(SetNotSupported);
  });

  it("sets a large long exactly", () => {
    const max = { $integer: "9223372036854775807" };
    expect(String(javaSetValue(vmType("J"), max))).toBe("9223372036854775807");
    expect(String(javaSetValue(vmType("Ljava/lang/Long;"), max))).toBe("9223372036854775807");
    expect(Array.from(javaSetValue(vmType("[J"), [max, 1]) as unknown[], String)).toEqual(["9223372036854775807", "1"]);
    expect(() => javaSetValue(vmType("J"), { $integer: "9223372036854775808" })).toThrow("out of the range");
  });

  it("sets a long in an Object and a Bundle if an int is too small", () => {
    const object = javaSetValue(vmType("Ljava/lang/Object;"), 5000000000) as Java.Wrapper;
    expect(object.$className).toBe("java.lang.Long");
    const bundle = javaSetValue(vmType("Landroid/os/Bundle;"), { small: 1, large: 5000000000 }) as Java.Wrapper;
    expect(bundle.getInt("small")).toBe(1);
    expect(String(bundle.getLong("large"))).toBe("5000000000");
  });

  it("sets the value of an Object and of each field of a Bundle with the class that fits it", () => {
    const values = { text: "a", enabled: true, ratio: 0.5, count: 40000 };
    const bundle = javaSetValue(vmType("Landroid/os/Bundle;"), values) as Java.Wrapper;
    const objects = Object.values(values).map((value) => javaSetValue(vmType("Ljava/lang/Object;"), value) as Java.Wrapper);

    const classes = ["String", "Boolean", "Double", "Integer"].map((name) => `java.lang.${name}`);
    expect(objects.map((object) => object.$className)).toEqual(classes);
    expect([bundle.getString("text"), bundle.getBoolean("enabled"), bundle.getDouble("ratio"), bundle.getInt("count")]).toEqual(
      Object.values(values),
    );
  });

  it("sets a StringBuilder from text", () => {
    const builder = javaSetValue(vmType("Ljava/lang/StringBuilder;"), "Grüezi") as Java.Wrapper;
    expect(builder.$className).toBe("java.lang.StringBuilder");
    expect(String(builder.toString())).toBe("Grüezi");
    expect(() => javaSetValue(vmType("Ljava/lang/StringBuilder;"), 7)).toThrow("needs a string");
  });

  it("sets a ByteBuffer from bytes", () => {
    const buffer = javaSetValue(vmType("Ljava/nio/ByteBuffer;"), { hex: "00ff" }) as Java.Wrapper;
    expect(buffer.remaining()).toBe(2);
    expect(buffer.get(1)).toBe(-1);
    expect(() => javaSetValue(vmType("Ljava/nio/ByteBuffer;"), "text")).toThrow("needs { hex: ... } or { base64: ... }");
  });
});

describe("JavaHookManager with 'set'", () => {
  it("passes the set value to the method and records both values", async () => {
    const { manager, events, hook } = setup();
    const hooks = await hook("echoInt", [["int", "value", { set: 5 }]]);
    try {
      // The method returns what it received, so 5 proves that the app got the set value.
      expect(instance().echoInt(1)).toBe(5);
      expect(events).toHaveLength(1);
      expect(events[0].argsIn).toEqual([{ type: "int", name: "value", originalValue: 1, value: 5 }]);
    } finally {
      manager.unregisterHooks(hooks);
      await manager.prepareDetach();
    }
  });

  it("records both values of a parameter behind one with `direction: out`", async () => {
    const { manager, events, hook } = setup();
    const hooks = await hook("echoSecond", [
      ["[B", "buffer", { direction: "out" }],
      ["int", "value", { set: 5 }],
    ]);
    try {
      expect(instance().echoSecond(Java.array("byte", [1]), 1)).toBe(5);
      expect(events.map(({ argsIn }) => argsIn)).toEqual([[{ type: "int", name: "value", originalValue: 1, value: 5 }]]);
    } finally {
      manager.unregisterHooks(hooks);
      await manager.prepareDetach();
    }
  });

  it("replaces the return value the caller gets, while the method still runs", async () => {
    const { manager, events, hook } = setup();
    const calls: number[] = [];
    const hooks = await hook("echoInt", [["int", "value"]], { ...DEFAULT_DECODER_SETTINGS, set: 7 });
    try {
      calls.push(instance().echoInt(1));
      expect(calls).toEqual([7]);
      expect(events).toHaveLength(1);
      expect(events[0].returnValue).toEqual({ type: "int", originalValue: 1, value: 7 });
      // The argument is unchanged, so the method itself ran with what the caller passed.
      expect(events[0].argsIn).toEqual([{ type: "int", name: "value", value: 1 }]);
    } finally {
      manager.unregisterHooks(hooks);
      await manager.prepareDetach();
    }
  });

  it("replaces the return value also next to another hook of the method, which records the same", async () => {
    const { manager, events, hook } = setup();
    const hooks = await hook("echoInt", undefined, { ...DEFAULT_DECODER_SETTINGS, set: 7 });
    hooks.push(...(await hook("echoInt")));
    try {
      expect(instance().echoInt(1)).toBe(7);
      expect(events.map(({ returnValue }) => returnValue)).toEqual([
        { type: "int", originalValue: 1, value: 7 },
        { type: "int", value: 1 },
      ]);
    } finally {
      manager.unregisterHooks(hooks);
      await manager.prepareDetach();
    }
  });

  it("gives the caller the return value of the last hook that sets one", async () => {
    const { manager, events, hook } = setup();
    const hooks: JavaHook[] = [];
    for (const set of [7, 8]) hooks.push(...(await hook("echoInt", undefined, { ...DEFAULT_DECODER_SETTINGS, set })));
    try {
      expect(instance().echoInt(1)).toBe(8);
      expect(events.map(({ returnValue }) => returnValue)).toEqual([7, 8].map((value) => ({ type: "int", originalValue: 1, value })));
    } finally {
      manager.unregisterHooks(hooks);
      await manager.prepareDetach();
    }
  });

  it("sets a string", async () => {
    const { manager, events, hook } = setup();
    const hooks = await hook("echoString", [["java.lang.String", "text", { set: "patched" }]]);
    try {
      expect(String(instance().echoString(Java.use("java.lang.String").$new("original")))).toBe("patched");
      expect(events[0].argsIn).toEqual([{ type: "java.lang.String", name: "text", originalValue: "original", value: "patched" }]);
    } finally {
      manager.unregisterHooks(hooks);
      await manager.prepareDetach();
    }
  });

  it("sets bytes from hex", async () => {
    const { manager, hook } = setup();
    const hooks = await hook("echoBytes", [["[B", "data", { set: { hex: "0x0f23" } }]]);
    try {
      const original = Java.array("byte", [1, 2]);
      expect(Array.from(instance().echoBytes(original) as unknown as number[])).toEqual([15, 35]);
    } finally {
      manager.unregisterHooks(hooks);
      await manager.prepareDetach();
    }
  });

  it("shows only the slice of the set value, as of the original one", async () => {
    const { manager, events, hook } = setup();
    const hooks = await hook("echoBytes", [["[B", "data", { slice: { length: 2 }, set: { hex: "01020304" } }]]);
    try {
      expect(Array.from(instance().echoBytes(Java.array("byte", [9, 8, 7])) as unknown as number[])).toEqual([1, 2, 3, 4]);
      expect(events[0].argsIn).toEqual([{ type: "[B", name: "data", originalValue: "0x0908", value: "0x0102" }]);
    } finally {
      manager.unregisterHooks(hooks);
      await manager.prepareDetach();
    }
  });

  it("only sets the value of a call that the argFilter records", async () => {
    const { manager, events, hook } = setup();
    const hooks = await hook("echoInt", [["int", "value", { argFilter: { equals: 7 }, set: 5 }]]);
    try {
      expect(instance().echoInt(1)).toBe(1);
      expect(events).toHaveLength(0);
      expect(instance().echoInt(7)).toBe(5);
      expect(events).toHaveLength(1);
    } finally {
      manager.unregisterHooks(hooks);
      await manager.prepareDetach();
    }
  });

  it("only replaces the return value of a call that the returnFilter records", async () => {
    const { manager, events, hook } = setup();
    const hooks = await hook("echoInt", [["int", "value"]], { ...DEFAULT_DECODER_SETTINGS, returnFilter: { equals: 7 }, set: 5 });
    try {
      expect(instance().echoInt(1)).toBe(1);
      expect(events).toHaveLength(0);
      expect(instance().echoInt(7)).toBe(5);
      expect(events.map((event) => event.returnValue)).toEqual([{ type: "int", originalValue: 7, value: 5 }]);
    } finally {
      manager.unregisterHooks(hooks);
      await manager.prepareDetach();
    }
  });

  it("records the call and warns once when the type can't take the value", async () => {
    const { manager, events, hook } = setup();
    const warnSpy = spyOn(logger, "warn");
    const hooks = await hook("echoInt", [["int", "value", { set: "text" }]]);
    try {
      expect(instance().echoInt(1)).toBe(1);
      expect(instance().echoInt(2)).toBe(2);
      expect(events).toHaveLength(2);
      expect(events[0].argsIn).toEqual([{ type: "int", name: "value", value: 1 }]);
      const warnings = warnSpy.mock.calls.map(([message]) => String(message)).filter((message) => message.includes("'set'"));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("needs a number");
    } finally {
      warnSpy.mockRestore();
      manager.unregisterHooks(hooks);
      await manager.prepareDetach();
    }
  });

  it("warns that 'set' on an out parameter changes nothing", async () => {
    const { manager, hook } = setup();
    const warnSpy = spyOn(logger, "warn");
    try {
      const hooks = await hook("echoInt", [["int", "value", { direction: "out", set: 5 }]]);
      const warnings = warnSpy.mock.calls.map(([message]) => String(message));
      expect(warnings.some((message) => message.includes("has no effect with 'direction: out'"))).toBe(true);
      manager.unregisterHooks(hooks);
    } finally {
      warnSpy.mockRestore();
      await manager.prepareDetach();
    }
  });
});
