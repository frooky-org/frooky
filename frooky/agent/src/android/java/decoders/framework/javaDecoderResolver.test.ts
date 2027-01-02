import Java from "frida-java-bridge";
import type { DecoderArgValues } from "../../../../shared/decoders/framework/decoderArgs";

import { withDecoders } from "../../../../shared/decoders/framework/decoderChoice";
import type { DecodeSettings } from "../../../../shared/decoders/framework/decoderTypes";
import { DEFAULT_BASE_DECODER_SETTINGS } from "../../../../shared/defaultValues";
import type { DecoderSettings } from "../../../../shared/frookySettings";
import { normalizeValueSettings } from "../../../../shared/input/inputSettings";
import type { InputTypes } from "../../../../shared/input/inputTypes";
import { readTypes } from "../../../../shared/input/inputTypes";
import { logger } from "../../../../shared/logger";
import { JavaDecoder } from "../javaDecoder";
import { JavaDecoderResolver } from "./javaDecoderResolver";
import { JAVA_REGISTRY } from "./javaRegistry";

type TestSettings = Partial<DecoderSettings> & { name?: string; types?: InputTypes; declaringClass?: string };

function decoderOf(type: string, { name, types, declaringClass, ...settings }: TestSettings = {}) {
  return new JavaDecoderResolver({
    type,
    name,
    declaringClass: declaringClass === undefined ? undefined : Java.use(declaringClass),
    settingsByType: types && readTypes(types).settings,
    settings: normalizeValueSettings(settings, DEFAULT_BASE_DECODER_SETTINGS),
  }).resolveDecoder();
}

const decode = (type: string, value: unknown, settings?: TestSettings, slice?: DecoderArgValues) => decoderOf(type, settings).decode(value, slice);
const valueOf = (type: string, value: unknown, settings?: TestSettings, slice?: DecoderArgValues): any => decode(type, value, settings, slice).value;

const javaBytes = (...bytes: number[]) => Java.array("byte", bytes) as unknown as Java.Wrapper;
const javaString = (text: string): Java.Wrapper => Java.use("java.lang.String").$new(text);
const typed = (type: string, value: unknown) => ({ type, value });
const typedString = (value: string) => ({ type: "java.lang.String", value });
const array = (type: string, values: any[]) => Java.array(type, values);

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

const text = (value: string) => javaBytes(...Array.from(value, (character) => character.charCodeAt(0)));
const integer = (value: number) => (Java.use("java.lang.Integer") as any).valueOf(value);
const uri = () => Java.use("java.net.URI").create("https://example.org/path");

// The warnings of each test in a `describe`.
function recordedWarnings(): () => string[] {
  let warnSpy: Mock;
  beforeEach(() => {
    warnSpy = spyOn(logger, "warn");
  });
  afterEach(() => {
    warnSpy.mockRestore();
  });
  return () => warnSpy.mock.calls.map(([message]) => String(message));
}

describe("the runtime class of a Java value", () => {
  it("decides for each call how a value is shown", () => {
    const decoder = decoderOf("java.lang.Object");
    const valueNow = (value: unknown) => decoder.decode(value).value;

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

  it("is also used for an array in an Object, which the bridge wraps without its elements", () => {
    const shown = (type: string, values: any[], settings?: TestSettings) =>
      valueOf("java.lang.Object", Java.cast((array(type, values) as any).$h, Java.use("java.lang.Object")), settings);

    expect(shown("byte", [0x68, 0x69])).toEqual(typed("[B", "hi"));
    expect(shown("char", ["h", "i"])).toEqual(typed("[C", "hi"));
    expect(shown("boolean", [true, false])).toEqual(typed("[Z", [true, false]));
    expect(shown("short", [1000, -3000])).toEqual(typed("[S", [1000, -3000]));
    expect(shown("int", [1, -2])).toEqual(typed("[I", [1, -2]));
    expect(shown("long", [1234567890])).toEqual(typed("[J", [1234567890]));
    expect(shown("float", [1.5])).toEqual(typed("[F", [1.5]));
    expect(shown("double", [3.14])).toEqual(typed("[D", [3.14]));
    expect(shown("byte", [])).toEqual(typed("[B", ""));
    expect(shown("int", [1, 2, 3], { maxItems: 2 })).toEqual(typed("[I", [1, 2, "[truncated at 2]"]));
    expect(shown("byte", [0x68, 0x69], { decoder: "hex" })).toBe("0x6869");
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
    const decoder = decoderOf("java.lang.Object", { decoder: "fields" });

    expect(decoder.decode(objects[0]).value).toEqual({ value: 1 });
    expect(decoder.decode(objects[1]).value).toMatch(/^frooky\.test\.SameName@/);
  });
});

describe("the named decoders on Java values", () => {
  const warnings = recordedWarnings();

  it("string: shows the text of any value", () => {
    expect(valueOf("java.net.URI", uri(), { decoder: "string" })).toBe("https://example.org/path");
    expect(valueOf("java.util.List", javaList("a", "b"), { decoder: "string" })).toBe("[a, b]");
    expect(valueOf("int", 5, { decoder: "string" })).toBe("5");
    expect(valueOf("java.lang.Object", integer(5), { decoder: "string" })).toBe("5");
    expect(valueOf("[B", javaBytes(0x68, -61, -87), { decoder: "string" })).toBe("hé");
    expect(valueOf("[B", text("ABCDE"), { decoder: "string", maxLength: 3 })).toBe("ABC...");
    expect(valueOf("java.io.Serializable", Java.cast(uri(), Java.use("java.io.Serializable")), { decoder: "string" })).toBe(
      "https://example.org/path",
    );
  });

  it("hex: shows bytes, and the bits of a number", () => {
    expect(valueOf("[B", text("hi"), { decoder: "hex" })).toBe("0x6869");
    expect(valueOf("[B", javaBytes(1, 2, 3), { decoder: "hex", maxLength: 2 })).toBe("0x0102...");
    expect(valueOf("int", -1, { decoder: "hex" })).toBe("0xffffffff");
    expect(valueOf("byte", -1, { decoder: "hex" })).toBe("0xff");
    expect(valueOf("long", int64("-2"), { decoder: "hex" })).toBe("0xfffffffffffffffe");
    expect(valueOf("float", 1.5, { decoder: "hex" })).toBe("0x3fc00000");
    expect(valueOf("double", 1.5, { decoder: "hex" })).toBe("0x3ff8000000000000");
    expect(valueOf("boolean", true, { decoder: "hex" })).toBe("0x1");
    expect(valueOf("java.math.BigInteger", Java.use("java.math.BigInteger").$new("65535"), { decoder: "hex" })).toBe("0xffff");
    const [twoBytes, withSign] = ["65535", "16777215"].map((value) => Java.use("java.math.BigInteger").$new(value));
    expect([1, 2].map((maxLength) => valueOf("java.math.BigInteger", twoBytes, { decoder: "hex", maxLength }))).toEqual(["0xff...", "0xffff"]);
    expect(valueOf("java.math.BigInteger", withSign, { decoder: "hex", maxLength: 2 })).toBe("0xffff...");
    expect(valueOf("java.math.BigInteger", Java.use("java.math.BigInteger").$new("66051"), { decoder: "hex", maxLength: 2 })).toBe("0x0102...");
    expect(valueOf("[I", Java.array("int", [1, -1]), { decoder: "hex" })).toEqual(["0x1", "0xffffffff"]);
    expect(valueOf("[C", Java.array("char", ["a"]), { decoder: "hex" })).toEqual(["0x61"]);
    expect(valueOf("java.lang.String", javaString("hé"), { decoder: "hex" })).toBe("0x68c3a9");
    expect(valueOf("java.lang.String", "hello", { decoder: "hex", maxLength: 2 })).toBe("0x6865...");
  });

  it("hex and sha256: don't fit a negative BigInteger, whose bytes are those of another number", () => {
    const n = (value: string) => Java.use("java.math.BigInteger").$new(value);

    for (const decoder of ["hex", "sha256"]) expect(valueOf("java.math.BigInteger", n("-1"), { decoder })).toBe("-1");
    expect(warnings()[0]).toContain("Decoder 'hex' failed on java.math.BigInteger: Error: it is negative");
    expect(["255", "0", "128"].map((value) => valueOf("java.math.BigInteger", n(value), { decoder: "hex" }))).toEqual(["0xff", "0x00", "0x80"]);
  });

  it("hex and sha256: show the UTF-8 bytes of a StringBuilder", () => {
    const builder = Java.use("java.lang.StringBuilder").$new("hé");

    expect(valueOf("java.lang.StringBuilder", builder, { decoder: "hex" })).toBe("0x68c3a9");
    expect([1, 2, 3].map((maxLength) => valueOf("java.lang.StringBuilder", builder, { decoder: "hex", maxLength }))).toEqual([
      "0x68...",
      "0x68...",
      "0x68c3a9",
    ]);
    expect(valueOf("java.lang.StringBuilder", builder, { decoder: "sha256" })).toEqual(valueOf("java.lang.String", "hé", { decoder: "sha256" }));
    expect(warnings()).toEqual([]);
  });

  it("sha256: shows the hash of all bytes, and that it is one", () => {
    const hash = { sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" };
    expect(valueOf("[B", text("abc"), { decoder: "sha256", maxLength: 1 })).toEqual(hash);
    expect(valueOf("java.lang.String", javaString("abc"), { decoder: "sha256", maxLength: 1 })).toEqual(hash);
    const chars = Java.array("char", ["a", "b", "c"]);
    expect(valueOf("[C", chars, { decoder: "sha256", maxLength: 1 })).toEqual(hash);
    expect(valueOf("[C", Java.array("char", ["x", "a", "b", "c"]), { decoder: "sha256" }, { offset: 1 })).toEqual(hash);
    expect(warnings()).toEqual([]);
    expect(valueOf("[C", chars, { decoder: "sha256", maxBytesRead: 2 })).toBe("abc");
    expect(warnings()).toHaveLength(1);
  });

  it("adds the objectId to an object, whatever its decoder shows, and not to the objects in it", () => {
    const [list, bytes] = [javaList("a"), text("a")];
    const idOf = (object: Java.Wrapper) => (Java.use("java.lang.System").identityHashCode(object) >>> 0).toString(16);

    expect(decode("java.util.List", list, { objectId: true })).toEqual({
      type: "java.util.List",
      name: undefined,
      value: typed("java.util.ArrayList", [typed("java.lang.String", "a")]),
      objectId: idOf(list),
    });
    expect(decode("java.util.ArrayList", list, { objectId: true })).toMatchObject({ value: [typed("java.lang.String", "a")], objectId: idOf(list) });
    expect(decode("[B", bytes, { objectId: true, decoder: "hex" })).toMatchObject({ value: "0x61" });
    expect(decode("int", 7, { objectId: true })).toEqual({ type: "int", name: undefined, value: 7 });
    expect(decode("java.lang.Object", null, { objectId: true }).value).toBeNull();
    expect(warnings()).toEqual(["int has no 'objectId': it is no object"]);
  });

  it("elements: shows the elements of a list or a map", () => {
    const path = Java.use("java.nio.file.Paths").get("/system/etc", Java.array("java.lang.String", []));

    expect(valueOf("java.nio.file.Path", path, { decoder: "elements" }).map(({ value }: { value: string }) => value)).toEqual(["system", "etc"]);
  });

  it("apply to the elements of an array or a list, and to the values of a map", () => {
    const map = Java.use("java.util.HashMap").$new();
    map.put("flags", integer(255));

    expect(valueOf("[Ljava.lang.String;", Java.array("java.lang.String", ["hi", "yo"]), { decoder: "hex" })).toEqual(["0x6869", "0x796f"]);
    expect(valueOf("java.util.List", javaList(text("hi")), { decoder: "hex" })).toEqual([typed("[B", "0x6869")]);
    expect(valueOf("java.util.HashMap", map, { decoder: "hex" })).toEqual({ flags: typed("java.lang.Integer", "0xff") });
  });
});

describe("constant and bitmask on Java values", () => {
  const warnings = recordedWarnings();

  const constants = { ENCRYPT: 1, DECRYPT: 2, HIGH: 0x80000000 };

  it("show the names of the given constants, or the number without a match", () => {
    expect(valueOf("int", 1, { decoder: { constant: constants } })).toBe("ENCRYPT");
    expect(valueOf("int", -2147483648, { decoder: { constant: constants } })).toBe("HIGH");
    expect(valueOf("int", 7, { decoder: { constant: constants } })).toBe(7);
    expect(valueOf("long", int64(2), { decoder: { constant: constants } })).toBe("DECRYPT");
    expect(valueOf("int", 3, { decoder: { bitmask: constants } })).toEqual(["ENCRYPT", "DECRYPT"]);
    expect(valueOf("int", 9, { decoder: { bitmask: constants } })).toEqual(["ENCRYPT", "0x8"]);
    expect(valueOf("java.lang.Integer", integer(2), { decoder: { constant: constants } })).toBe("DECRYPT");
  });

  it("are known to a filter, also for a boxed number whose type has the decoder in the hook file", () => {
    const types: InputTypes = { "java.lang.Integer": { decoder: { constant: constants } } };
    expect(valueOf("java.lang.Integer", integer(2), { types })).toBe("DECRYPT");
    expect(decoderOf("java.lang.Integer", { types }).filterConstants).toEqual(constants);
  });

  it("are known to a filter by their numbers if they are those of a class, whatever the type of the value", () => {
    const modes = { ENCRYPT_MODE: 1, DECRYPT_MODE: 2, WRAP_MODE: 3, UNWRAP_MODE: 4 };
    const ofCipher = { class: "javax.crypto.Cipher", names: "*_MODE" };
    for (const type of ["int", "java.lang.Integer", "java.lang.Object", "int[]", "java.util.List"]) {
      for (const decoder of [{ constant: ofCipher }, { bitmask: ofCipher }]) {
        expect(decoderOf(type, { decoder }).filterConstants).toEqual(modes);
      }
    }
    expect(decoderOf("int", { decoder: "constant", declaringClass: "javax.crypto.Cipher" }).filterConstants).toMatchObject(modes);
    expect(decoderOf("int", { decoder: { constant: { class: "com.example.Missing" } } }).filterConstants).toBeUndefined();
  });

  it("show the name of a negative constant", () => {
    const ofInteger = { class: "java.lang.Integer", names: "M*_VALUE" };
    expect(valueOf("int", -2147483648, { decoder: { constant: ofInteger } })).toBe("MIN_VALUE");
    expect(valueOf("int", -2147483648, { decoder: { bitmask: ofInteger } })).toEqual(["MIN_VALUE"]);
    for (const [type, top] of [
      ["byte", -128],
      ["short", -32768],
    ] as const) {
      expect([type, valueOf(type, top, { decoder: { bitmask: { LOW: 1, TOP: top } } })]).toEqual([type, ["TOP"]]);
    }
  });

  it("compare all 64 bits of a constant of a class", () => {
    const state = { class: "android.media.session.PlaybackState" };
    const ofLong = { class: "java.lang.Long", names: "M*_VALUE" };

    // PLAYBACK_POSITION_UNKNOWN is -1.
    expect(valueOf("long", int64(5), { decoder: { bitmask: state } })).toEqual(["ACTION_PLAY", "ACTION_STOP"]);
    expect(valueOf("long", int64(-1), { decoder: { bitmask: state } })).toEqual(["PLAYBACK_POSITION_UNKNOWN"]);
    for (const [value, name] of [
      ["9223372036854775807", "MAX_VALUE"],
      ["-9223372036854775808", "MIN_VALUE"],
    ]) {
      expect(valueOf("long", int64(value), { decoder: { bitmask: ofLong } })).toEqual([name]);
      expect(valueOf("long", int64(value), { decoder: { constant: ofLong } })).toBe(name);
    }
  });

  it("show the name of a constant that is a boolean", () => {
    const decoder = { constant: { class: "java.util.concurrent.ThreadPoolExecutor", names: "ONLY_*" } };

    expect([true, false].map((value) => valueOf("boolean", value, { decoder }))).toEqual(["ONLY_ONE", false]);
    expect(valueOf("java.lang.Boolean", (Java.use("java.lang.Boolean") as any).valueOf(true), { decoder })).toBe("ONLY_ONE");
  });

  it("show the names of the constants of a class, by default of the hooked one", () => {
    const declaringClass = "javax.crypto.Cipher";

    expect(valueOf("int", 1, { decoder: { constant: { class: "javax.crypto.Cipher", names: "*_MODE" } } })).toBe("ENCRYPT_MODE");
    expect(valueOf("int", 2, { decoder: { constant: { names: "*_MODE" } }, declaringClass })).toBe("DECRYPT_MODE");
    expect(valueOf("int", 3, { decoder: { constant: { names: "*_KEY" } }, declaringClass })).toBe("SECRET_KEY");
    expect(valueOf("int", 1, { decoder: "constant", declaringClass: "java.sql.Connection" })).toBe("TRANSACTION_READ_UNCOMMITTED");
    expect(valueOf("int", 0x10000000, { decoder: { bitmask: { class: "android.content.Intent", names: "FLAG_ACTIVITY_*_TASK" } } })).toEqual([
      "FLAG_ACTIVITY_NEW_TASK",
    ]);
    const ofIntent = { decoder: { bitmask: { names: "FLAG_ACTIVITY_*_TASK" } }, declaringClass: "android.content.Intent" };
    // FLAG_GRANT_READ_URI_PERMISSION is 1.
    expect(valueOf("int", 0x10000001, ofIntent)).toEqual(["FLAG_ACTIVITY_NEW_TASK", "0x1"]);
    expect(warnings()).toEqual([]);
  });

  it("show a value that several constants have as a number, with a warning, if the hook file doesn't choose with `names`", () => {
    const cipher = "javax.crypto.Cipher";
    const constant = decoderOf("int", { decoder: "constant", declaringClass: cipher, name: "opmode" });
    const ofIntent = decoderOf("int", { decoder: { bitmask: { class: "android.content.Intent" } } });

    // Only UNWRAP_MODE is 4.
    expect([1, 2, 3, 4].map((value) => constant.decode(value as any).value)).toEqual([1, 2, 3, "UNWRAP_MODE"]);
    // FLAG_ACTIVITY_NEW_TASK and FLAG_RECEIVER_FOREGROUND.
    expect(ofIntent.decode(0x10000000 as any).value).toEqual(["0x10000000"]);
    const [ofConstant, ofBitmask, ...others] = warnings();
    expect(ofConstant).toMatch(
      /^Decoder 'constant' can't name some values of int 'opmode': \w+ and \w+ of 'javax\.crypto\.Cipher' have the same value\. Choose the constants with 'names'$/,
    );
    expect(ofBitmask).toMatch(/^Decoder 'bitmask' can't name some values of int: /);
    expect(others).toEqual([]);
  });

  it("compare a char by its code, and not as text", () => {
    const decoder = { constant: { ONE: 1, DIGIT_ONE: 0x31, LETTER_A: 65, LAST: -1 } };

    expect(["1", "A", "B", "\uffff"].map((value) => valueOf("char", value, { decoder }))).toEqual(["DIGIT_ONE", "LETTER_A", "B", "LAST"]);
    expect(valueOf("[C", Java.array("char", ["A", "B"]), { decoder })).toEqual(["LETTER_A", "B"]);
    // The constants of a class are characters.
    const ofClass = { decoder: { constant: { names: "separatorChar" } }, declaringClass: "java.io.File" };
    expect(["/", "a"].map((value) => valueOf("char", value, ofClass))).toEqual(["separatorChar", "a"]);
  });

  it("don't fit a double", () => {
    const decoders = [{ constant: { ONE: 1 } }, { bitmask: { ONE: 1 } }];

    expect(decoders.map((decoder) => valueOf("double", 1, { decoder }))).toEqual([1, 1]);
    expect(warnings()).toEqual(["Decoder 'constant' doesn't fit double", "Decoder 'bitmask' doesn't fit double"]);
  });

  it("are compared with all bits of a long", () => {
    const decoder = { constant: { NONE: 0, TWO: 2, ERROR: -1 } };

    expect(["4294967296", "4294967298", "-1"].map((value) => valueOf("long", int64(value), { decoder }))).toEqual([2 ** 32, 2 ** 32 + 2, "ERROR"]);
  });

  it("are all known to a filter, also those with the same value", () => {
    const { filterConstants } = decoderOf("int", { decoder: "constant", declaringClass: "javax.crypto.Cipher" });

    expect(filterConstants).toMatchObject({ ENCRYPT_MODE: 1, PUBLIC_KEY: 1 });
  });

  it("are compared in the same way with `names`, which only chooses fewer of them", () => {
    const ofCipher = (names: string) => decoderOf("int", { decoder: { constant: { names } }, declaringClass: "javax.crypto.Cipher" });
    const shown = (names: string) => [1, 2, 3, 4].map((value) => ofCipher(names).decode(value as any).value);

    expect(shown("*_MODE")).toEqual(["ENCRYPT_MODE", "DECRYPT_MODE", "WRAP_MODE", "UNWRAP_MODE"]);
    expect(shown("*_KEY")).toEqual(["PUBLIC_KEY", "PRIVATE_KEY", "SECRET_KEY", 4]);
    expect(warnings()).toEqual([]);

    expect(ofCipher("*").decode(1 as any).value).toBe(1);
    expect(valueOf("int", 0x10000001, { decoder: { bitmask: { class: "android.content.Intent", names: "FLAG_*" } } })).toEqual([
      "FLAG_GRANT_READ_URI_PERMISSION",
      "0x10000000",
    ]);
    expect(warnings()).toHaveLength(2);
    expect(warnings()[0]).toMatch(/ have the same value\. Choose fewer constants with 'names'$/);
  });

  describe("with a list of `names`", () => {
    const PACKAGE_MANAGER = "android.content.pm.PackageManager";
    const ofPackageManager = (names: string[], name?: string) =>
      decoderOf("int", { decoder: { bitmask: { names } }, declaringClass: PACKAGE_MANAGER, name });
    const flagsIn = (names: string[], value: number): any => ofPackageManager(names).decode(value as any).value;
    const OF_GET_PACKAGE_INFO = [
      "GET_*S",
      "GET_META_DATA",
      "GET_INSTRUMENTATION",
      "MATCH_SYSTEM_ONLY",
      "MATCH_APEX",
      "MATCH_DIRECT_BOOT_AWARE",
      "MATCH_DIRECT_BOOT_UNAWARE",
    ];

    it("use the constants that at least one entry matches", () => {
      expect(flagsIn(OF_GET_PACKAGE_INFO, 0)).toEqual([]);
      expect(flagsIn(OF_GET_PACKAGE_INFO, 0x1080).sort()).toEqual(["GET_META_DATA", "GET_PERMISSIONS"]);
      const missing = Java.use("android.os.Build$VERSION").SDK_INT.value < 29 ? ["MATCH_APEX"] : [];
      expect(warnings()).toHaveLength(missing.length * 2);
      for (const warning of warnings()) expect(warning).toMatch(/ matching 'MATCH_APEX'$/);
    });

    it("leave out a constant with the same value that isn't meant", () => {
      expect(flagsIn(["GET_*S", "GET_META_DATA"], 0x40)).toEqual(["GET_SIGNATURES"]);
      expect(warnings()).toEqual([]);
    });

    it("show a value that several of the chosen constants have as hex, with a warning", () => {
      expect(flagsIn(["GET_*S", "GET_RESOLVED_FILTER"], 0x40)).toEqual(["0x40"]);
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toMatch(
        /^Decoder 'bitmask' can't name some values of int: (GET_SIGNATURES and GET_RESOLVED_FILTER|GET_RESOLVED_FILTER and GET_SIGNATURES) of 'android\.content\.pm\.PackageManager' have the same value\. Choose fewer constants with 'names'$/,
      );
    });

    it("count a constant once that several entries match, in any order", () => {
      for (const names of [
        ["GET_*S", "GET_PERMISSIONS"],
        ["GET_PERMISSIONS", "GET_*S", "GET_*S"],
      ]) {
        expect(flagsIn(names, 0x1000)).toEqual(["GET_PERMISSIONS"]);
      }
      expect(warnings()).toEqual([]);
    });

    it("name the entries without a constant of the type in one warning, and use the others", () => {
      expect(flagsIn(["GET_META_DATA", "GET_TYPO"], 0x80)).toEqual(["GET_META_DATA"]);
      const ofFlags = ofPackageManager(["GET_TYPO", "GET_META_DATA", "GET_ATTRIBUTIONS_LONG", "TYPO_*"], "flags");
      expect(ofFlags.decode(0x80 as any).value).toEqual(["GET_META_DATA"]);
      const missing = (value: string, names: string) =>
        `Decoder 'bitmask' lacks some constants for ${value}: '${PACKAGE_MANAGER}' has no static final int field matching ${names}`;
      expect(warnings()).toEqual([missing("int", "'GET_TYPO'"), missing("int 'flags'", "'GET_TYPO' or 'GET_ATTRIBUTIONS_LONG' or 'TYPO_*'")]);
    });

    it("show the number if no entry matches, with the same warning as a single pattern", () => {
      const single = { decoder: { bitmask: { names: "GET_TYPO" } }, declaringClass: PACKAGE_MANAGER };
      expect([flagsIn(["GET_TYPO"], 0x80), valueOf("int", 0x80, single)]).toEqual([128, 128]);
      const message = `Decoder 'bitmask' doesn't fit int: Error: '${PACKAGE_MANAGER}' has no static final int field matching 'GET_TYPO'`;
      expect(warnings()).toEqual([message, message]);
    });

    it("name one of several values with `constant`, also of another class and in `types`", () => {
      const names = ["ENCRYPT_MODE", "DECRYPT_MODE"];
      const ofCipher = { constant: { class: "javax.crypto.Cipher", names } };
      for (const settings of [
        { decoder: { constant: { names } }, declaringClass: "javax.crypto.Cipher" },
        { decoder: ofCipher },
        { types: { int: { decoder: ofCipher } } },
      ]) {
        expect([1, 2, 3].map((value) => valueOf("int", value, settings))).toEqual(["ENCRYPT_MODE", "DECRYPT_MODE", 3]);
      }
      expect(valueOf("int[]", Java.array("int", [1, 3]), { decoder: ofCipher })).toEqual(["ENCRYPT_MODE", 3]);
      expect(warnings()).toEqual([]);
    });

    it("are all known to a filter, which logs no warning of its own", () => {
      const decoder = ofPackageManager(["GET_META_DATA", "GET_PERMISSIONS", "GET_TYPO"]);
      expect(warnings()).toHaveLength(1);

      expect(decoder.filterConstants).toEqual({ GET_META_DATA: 0x80, GET_PERMISSIONS: 0x1000 });
      expect(warnings()).toHaveLength(1);
    });
  });

  it("show the number and log a warning if they have no constants for it", () => {
    expect(valueOf("int", 1, { decoder: "constant", name: "mode" })).toBe(1);
    expect(valueOf("int", 1, { decoder: { bitmask: { class: "com.example.Missing" } } })).toBe(1);
    expect(valueOf("int", 1, { decoder: { constant: { class: "android.content.Intent", names: "ACTION_*" } } })).toBe(1);
    expect(valueOf("int", 1, { decoder: { bitmask: { names: "NO_*" } }, declaringClass: "android.content.Intent" })).toBe(1);
    const [withoutConstants, withoutClass, withoutNames, withoutFlags] = warnings();
    expect(withoutConstants).toBe(
      "Decoder 'constant' doesn't fit int 'mode': Error: it needs its constants, e.g. 'decoder: { constant: { AF_INET: 2 } }'",
    );
    expect(withoutClass).toContain("com.example.Missing");
    expect(withoutNames).toBe(
      "Decoder 'constant' doesn't fit int: Error: 'android.content.Intent' has no static final int field matching 'ACTION_*'",
    );
    expect(withoutFlags).toBe("Decoder 'bitmask' doesn't fit int: Error: 'android.content.Intent' has no static final int field matching 'NO_*'");
  });
});

describe("a decoder that doesn't fit a Java value", () => {
  const warnings = recordedWarnings();

  it("is left out with one warning, which names the value", () => {
    expect(valueOf("boolean", true, { decoder: "sha256", name: "enabled" })).toBe(true);
    expect(valueOf("java.net.URI", uri(), { decoder: { fields: ["hostname"] }, name: "home" })).toBe("https://example.org/path");
    const [sha256, fields] = warnings();
    expect(sha256).toBe("Decoder 'sha256' doesn't fit boolean 'enabled'");
    expect(fields).toMatch(/^Decoder 'fields' doesn't fit java\.net\.URI 'home': Error: it has no field 'hostname', only authority, /);
  });

  it("passes a value that it can't read on to the next one, with a warning for the first of them", () => {
    const decoder = decoderOf("java.lang.String", { decoder: "sha256", maxBytesRead: 3, name: "token" });
    const valueNow = (value: string) => decoder.decode(value).value;

    expect(valueNow("too long")).toBe("too long");
    expect(valueNow("this too")).toBe("this too");
    expect(valueNow("abc")).toEqual({ sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" });
    expect(valueOf("[B", text("long"), { decoder: "sha256", maxBytesRead: 3, types: { "byte[]": { decoder: "hex" } } })).toBe("0x6c6f6e67");
    expect(warnings()).toHaveLength(2);
    expect(warnings()[0]).toContain("Decoder 'sha256' failed on java.lang.String 'token'");
  });
});

describe("types of the hook file for Java classes", () => {
  const warnings = recordedWarnings();

  it("decide how every value of a class is shown, wherever it is", () => {
    const types = { "java.net.URI": { decoder: { call: ["getHost"] } } };

    expect(valueOf("java.net.URI", uri(), { types })).toEqual({ getHost: "example.org" });
    expect(valueOf("java.util.List", javaList(uri()), { types }).value).toEqual([typed("java.net.URI", { getHost: "example.org" })]);
    expect(valueOf("java.net.URI", uri(), { types, decoder: "string" })).toBe("https://example.org/path");
  });

  it("take a class without its package, a nested class, an array and an interface", () => {
    const entry = Java.use("java.util.AbstractMap$SimpleEntry").$new(javaString("k"), javaString("v"));

    expect(valueOf("java.net.URI", uri(), { types: { URI: { decoder: "string" } } })).toBe("https://example.org/path");
    expect(valueOf("java.lang.Object", entry, { types: { "java.util.AbstractMap.SimpleEntry": { decoder: "string" } } }).value).toBe("k=v");
    expect(valueOf("java.lang.Object", entry, { types: { "java.util.Map.Entry": { decoder: "string" } } }).value).toBe("k=v");
    expect(valueOf("[B", text("hi"), { types: { "byte[]": { decoder: "hex" } } })).toBe("0x6869");
  });

  it("win over what frooky knows, also with an interface over a class", () => {
    const spec = Java.use("javax.crypto.spec.IvParameterSpec").$new(javaBytes(1, 2));
    const types = { "java.io.Serializable": { decoder: "string" }, "java.security.spec.AlgorithmParameterSpec": { decoder: "fields" } } as const;

    expect(decode("javax.crypto.spec.IvParameterSpec", spec, { types }).value).toEqual({ iv: "0x0102" });
  });

  it("win over what frooky knows about a field of a class", () => {
    const cipher = Java.use("javax.crypto.Cipher").getInstance("AES/GCM/NoPadding");
    const types = { int: { decoder: "hex" } } as const;

    expect(valueOf("javax.crypto.Cipher", cipher).opmode).toBe("UNINITIALIZED");
    expect(valueOf("javax.crypto.Cipher", cipher, { types }).opmode).toBe("0x0");
  });

  it("decide how the values of a map are shown, but not its keys, which are names", () => {
    const map = Java.use("java.util.HashMap").$new();
    map.put(integer(255), integer(255));
    map.put(javaString("name"), javaString("frooky"));
    const types = { Integer: { decoder: "hex" }, String: { decoder: "sha256" } } as const;

    expect(valueOf("java.util.HashMap", map, { types })).toEqual({
      "255": typed("java.lang.Integer", "0xff"),
      name: typed("java.lang.String", { sha256: "e710c5b88dc209bb723ca261d2a1828cc1089fd23f9f81e92a079e0111219afc" }),
    });
  });

  it("add the objectId to a field of their class, next to its value", () => {
    const intent = Java.use("android.content.Intent").$new("android.intent.action.VIEW");
    const objectId = (Java.use("java.lang.System").identityHashCode(intent) >>> 0).toString(16);
    const item = valueOf("android.content.ClipData$Item", Java.use("android.content.ClipData$Item").$new(intent), {
      decoder: { fields: ["mIntent"] },
      types: { "android.content.Intent": { decoder: { fields: ["mAction"] }, objectId: true } },
    });

    expect(JSON.parse(JSON.stringify(item))).toEqual({ mIntent: { value: { mAction: "android.intent.action.VIEW" }, objectId } });
  });

  it("let the setting that is closest to the value win, for each setting on its own", () => {
    const key = Java.use("javax.crypto.spec.SecretKeySpec").$new(javaBytes(1, 2, 3, 4, 5), "AES");
    const types = { "java.security.Key": { maxLength: 2 } };

    // The decoder and `byteFormat` still come from frooky.
    expect(valueOf("javax.crypto.spec.SecretKeySpec", key, { types }).encoded).toBe("0x0102...");
    expect(valueOf("javax.crypto.spec.SecretKeySpec", key, { types, maxLength: 3 }).encoded).toBe("0x010203...");
  });

  it("name the class in a warning about a decoder that doesn't fit it", () => {
    const types = { "java.net.URI": { decoder: "sha256" as const } };

    expect(valueOf("java.util.List", javaList(uri()), { types, name: "links" }).value).toEqual([typed("java.net.URI", "https://example.org/path")]);
    expect(warnings()).toEqual(["Decoder 'sha256' doesn't fit java.net.URI in java.util.List 'links'"]);
  });
});

describe("a decoder for a class of Java", () => {
  class TestDecoder extends JavaDecoder {
    static override readonly decoderName = "test";
    static decodeWith: (decoder: any, value: Java.Wrapper, settings: DecodeSettings) => unknown;
    decode(value: Java.Wrapper, settings: DecodeSettings): unknown {
      return TestDecoder.decodeWith(this, value, settings);
    }
  }
  const decodedBy = (decodeWith: typeof TestDecoder.decodeWith, type: string, value: unknown, settings?: TestSettings) => {
    TestDecoder.decodeWith = decodeWith;
    return valueOf(type, value, { decoder: TestDecoder, ...settings });
  };

  describe("of an app", () => {
    const known = JAVA_REGISTRY as Record<string, unknown>;
    class SessionDecoder extends JavaDecoder {
      static override readonly types = ["com.example.Session"];

      decode(session: Java.Wrapper) {
        const [header, payload] = String(session.token.value).split(".");
        return {
          user: session.user.value,
          algorithm: JSON.parse(header).alg,
          claims: JSON.parse(payload),
          expires: new Date(Number(session.expiresAt.value)).toISOString(),
          device: session.device.value,
        };
      }
    }
    let session: Java.Wrapper;
    beforeAll(() => {
      const Session = registerTestClass({
        name: "com.example.Session",
        fields: { user: "java.lang.String", token: "java.lang.String", expiresAt: "long", device: "java.lang.Object" },
      });
      session = Session.$new();
      session.user.value = "alice";
      session.token.value = '{"alg":"HS256"}.{"admin":true}.x';
      session.expiresAt.value = int64("1798354800000");
      session.device.value = Java.use("java.util.Locale").$new("de", "CH");
      Object.assign(known, withDecoders({}, { SessionDecoder }));
    });
    afterAll(() => {
      delete known["com.example.Session"];
    });

    it("is found by its `types`, and gets the object as a wrapper", () => {
      const expected = {
        user: "alice",
        algorithm: "HS256",
        claims: { admin: true },
        expires: "2026-12-27T07:00:00.000Z",
        device: { type: "java.util.Locale", value: "de_CH" },
      };
      expect(valueOf("com.example.Session", session)).toEqual(expected);
      expect(valueOf("java.util.ArrayList", javaList(session))).toEqual([{ type: "com.example.Session", value: expected }]);
    });
  });

  it("reads the part of the value that the slice of the call says, and gets the objectId next to what it returns", () => {
    const bytes = text("frooky");
    TestDecoder.decodeWith = (decoder, value, settings) => [
      decoder.toText(value, settings)[0],
      { length: settings.slice?.length, offset: settings.slice?.offset },
    ];
    const read = decode("[B", bytes, { decoder: TestDecoder, slice: { length: "count" }, objectId: true }, { length: 3, offset: 1 });
    expect(read).toMatchObject({
      value: ["roo", { length: 3, offset: 1 }],
      objectId: (Java.use("java.lang.System").identityHashCode(bytes) >>> 0).toString(16),
    });
  });

  it("reads any other object by its class", () => {
    const lengthOf = (value: unknown) =>
      decodedBy((decoder, _, settings) => decoder.toText(value, settings)[0].length, "java.lang.Object", integer(1));

    expect(lengthOf(javaString("text"))).toBe(4);
    expect(lengthOf("a string of JavaScript")).toBe(22);
    expect(lengthOf(text("bytes"))).toBe(5);
    expect(lengthOf(Java.use("java.lang.StringBuilder").$new("builder"))).toBe(7);
  });

  it("reads a long and an array of objects as Frida gives them, and fails for null instead of ending the app", () => {
    const strings = Java.array("java.lang.String", ["a", "b"]);
    const read = (decoder: any, _: unknown, settings: DecodeSettings) => {
      const elements: string[] = [];
      decoder.toList(strings, settings, (element: unknown) => elements.push(decoder.toText(element, settings)[0]));
      return { number: decoder.toNumber(int64(5)), elements };
    };
    expect(decodedBy(read, "java.lang.Object", integer(1))).toEqual({ number: 5, elements: ["a", "b"] });
    expect(() => decodedBy((decoder, _, settings) => decoder.toText(NULL, settings), "java.lang.Object", integer(1))).not.toThrow();
  });

  it("uses the slice of the hook file only for the value itself", () => {
    const arrays = Java.array("[B", [text("first"), text("second"), text("third")]);
    TestDecoder.decodeWith = (decoder, value, settings) => {
      const elements: string[] = [];
      decoder.toList(value, settings, (element: unknown) => elements.push(decoder.toText(element, settings)[0]));
      return elements;
    };
    expect(decode("[[B", arrays, { decoder: TestDecoder, slice: { length: 1 } }, { offset: 1, length: 1 }).value).toEqual(["second"]);
  });

  it("decodes the elements of a long list before their references are freed", () => {
    const list = javaList(...Array.from({ length: 100 }, (_, i) => javaString(`text ${i}`)));
    const read = (decoder: any, value: Java.Wrapper, settings: DecodeSettings) => {
      const elements: unknown[] = [];
      decoder.toList(value, settings, (element: unknown) => elements.push(decoder.decodeInner(element)));
      return elements;
    };
    const decoded = decodedBy(read, "java.util.ArrayList", list, { maxItems: 99 });

    expect(decoded).toHaveLength(99);
    expect([decoded[0], decoded[98]]).toEqual([typedString("text 0"), typedString("text 98")]);
  });

  it("gets null for a field that has the object itself, and an object of another class is decoded by its own decoder", () => {
    const read = (decoder: any, error: Java.Wrapper) => decoder.toFields(error, "cause", "detailMessage");
    const inner = Java.use("java.io.IOException").$new("no file");
    const outer = Java.use("java.lang.IllegalStateException").$new("failed", inner);

    expect(decodedBy(read, "java.lang.IllegalStateException", outer)).toMatchObject({
      detailMessage: "failed",
      cause: { type: "java.io.IOException" },
    });
    expect(decodedBy(read, "java.io.IOException", inner)).toEqual({ detailMessage: "no file", cause: null });
  });
});
