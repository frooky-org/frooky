import Java from "frida-java-bridge";
import { logger } from "../../../../shared/logger";
import type { DecoderChoice } from "../../../../shared/frookySettings";
import { DEFAULT_BASE_DECODER_SETTINGS } from "../../../../shared/defaultValues";
import type { DecoderSettings } from "../../../../shared/frookySettings";
import { isExceptionPending } from "../../jni";
import { JavaDecoderResolver } from "../framework/javaDecoderResolver";
import { javaFields, javaMethods } from "./javaMembers";

function valueOf(type: string, value: unknown, settings: Partial<DecoderSettings> = {}): any {
  const decoder = new JavaDecoderResolver({ type, settings: { ...DEFAULT_BASE_DECODER_SETTINGS, ...settings } }).resolveDecoder();
  return decoder.decode(value).value;
}

const javaBytes = (...bytes: number[]) => Java.array("byte", bytes) as unknown as Java.Wrapper;
const typed = (type: string, value: unknown) => ({ type, value });

// Java.registerClass() writes a file, for which an app needs a folder of its own, and it changes the class loader.
function registerTestClass(spec: Java.ClassSpec): Java.Wrapper {
  const { loader } = Java.classFactory;
  Java.classFactory.cacheDir = `/data/data/${Java.use("android.app.ActivityThread").currentPackageName()}/cache`;
  const testClass = Java.registerClass(spec);
  (Java.classFactory as { loader: Java.Wrapper | null }).loader = loader;
  return testClass;
}

// In a method of the app, for which Android hides the private fields of its classes from reflection.
function inAppMethod<T>(run: () => T): T {
  let result: T | undefined;
  const implementation = () => void (result = run());
  const Caller = registerTestClass({
    name: `frooky.test.Caller${Date.now()}`,
    methods: { run: { returnType: "void", argumentTypes: [], implementation } },
  });
  Caller.$new().run();
  return result!;
}

const labelsOf = (className: string) => new Map(javaMethods(className).map(({ name, label }) => [name, label]));
const wildcardNames = (className: string) =>
  javaMethods(className)
    .filter(({ onlyByFullName }) => !onlyByFullName)
    .map(({ name }) => name);

describe("the fields of a Java object", () => {
  it("are also those of its superclasses and the private ones, also in a method of the app", () => {
    const names = inAppMethod(() => javaFields("android.content.pm.LabeledIntent").map(({ name }) => name));

    // LabeledIntent extends Intent.
    for (const name of ["mSourcePackage", "mAction", "mExtras"]) expect(names).toContain(name);
    expect(names).not.toContain("FLAG_ACTIVITY_NEW_TASK");
  });

  it("are also the ones that a field of a subclass hides, with the name of their class", () => {
    const { loader } = Java.classFactory;
    Java.classFactory.cacheDir = `/data/data/${Java.use("android.app.ActivityThread").currentPackageName()}/cache`;
    const suffix = Date.now();
    const [base, sub] = [`frooky.test.Base${suffix}`, `frooky.test.Sub${suffix}`];
    try {
      const fields = { a: "java.lang.String", url: "java.lang.String" };
      const Base = Java.registerClass({ name: base, fields });
      const Sub = Java.registerClass({ name: sub, superClass: Base, fields: { a: "java.lang.String" } });
      const object = Sub.$new();
      const set = (declaring: Java.Wrapper, name: string, value: string) => {
        const field = Java.cast(declaring.class, Java.use("java.lang.Class")).getDeclaredField(name);
        field.setAccessible(true);
        field.set(object, Java.use("java.lang.String").$new(value));
      };
      set(Sub, "a", "of Sub");
      set(Base, "a", "of Base");
      set(Base, "url", "https://example.org");
      const decode = (decoder: DecoderChoice) => valueOf(sub, object, { decoder });

      const both = { a: "of Sub", [`${base}.a`]: "of Base" };
      expect(decode("fields")).toEqual({ ...both, url: "https://example.org" });
      expect(decode({ fields: "a" })).toEqual(both);
      expect(decode({ fields: [["a", "token"]] })).toEqual({ token: "of Sub", [`${base}.a`]: "of Base" });
      expect(decode({ fields: [[`${base}.a`, "inherited"]] })).toEqual({ inherited: "of Base" });
      // The pattern is for the name, not for the class.
      expect(decode({ fields: ["u*", "f*"] })).toEqual({ url: "https://example.org" });
    } finally {
      (Java.classFactory as { loader: Java.Wrapper | null }).loader = loader;
    }
  });

  it("keep their sign and their characters, like the values that its methods return", () => {
    const method = (returnType: string, result: unknown) => ({ returnType, argumentTypes: [], implementation: () => result });
    const Grade = registerTestClass({
      name: "frooky.test.Grade",
      fields: { letter: "char", offset: "byte", change: "short" },
      methods: { getLetter: method("char", "B"), getOffset: method("byte", -2), getChange: method("short", -300) },
    });
    const grade = Grade.$new();
    grade.letter.value = "A";
    grade.offset.value = -1;
    grade.change.value = -200;

    expect(valueOf("frooky.test.Grade", grade, { decoder: "fields" })).toEqual({ letter: "A", offset: -1, change: -200 });
    expect(valueOf("frooky.test.Grade", grade, { decoder: { call: "get*" } })).toEqual({ getLetter: "B", getOffset: -2, getChange: -300 });
  });

  it("have the types that the class declares", () => {
    const types = new Map(javaFields("android.content.Intent").map(({ name, type }) => [name, type]));

    expect(types.get("mFlags")).toBe("int");
    expect(types.get("mAction")).toBe("java.lang.String");
  });
});

describe("the methods of a Java object", () => {
  it("are named without get and is in a registry, and keep IV and has", () => {
    expect(labelsOf("javax.crypto.spec.IvParameterSpec").get("getIV")).toBe("IV");
    const location = labelsOf("android.location.Location");
    expect(location.get("getLatitude")).toBe("latitude");
    expect(location.get("isFromMockProvider")).toBe("fromMockProvider");
    expect(location.get("hasAltitude")).toBe("hasAltitude");
  });

  it("have no parameters and return a value", () => {
    const names = javaMethods("java.net.URI").map(({ name }) => name);

    expect(names).toContain("getHost");
    expect(names).not.toContain("resolve");
    expect(javaMethods("java.nio.ByteBuffer").filter(({ name }) => name === "position")).toHaveLength(1);
  });

  it("have the type that the class declares, not the one of the method that they override", () => {
    const buffer = Java.use("java.nio.ByteBuffer").wrap(javaBytes(0x68, 0x69));

    // Buffer.array() returns an Object.
    expect(valueOf("java.nio.ByteBuffer", buffer, { decoder: { call: ["array"] } })).toEqual({ array: "hi" });
  });

  it("are selected by a wildcard if they are public and their name matches", () => {
    for (const name of ["getName", "isDirectory", "exists", "length", "delete"]) expect(wildcardNames("java.io.File")).toContain(name);
    // Private, with a parameter, and without a return value.
    for (const name of ["isInvalid", "setReadable", "deleteOnExit"]) expect(wildcardNames("java.io.File")).not.toContain(name);
    expect(wildcardNames("java.util.ArrayList")).not.toContain("getClass");
  });

  it("run code of the object", () => {
    const bits = Java.use("java.util.BitSet").$new();
    bits.set(2);
    const call = (pattern: string) => valueOf("java.util.BitSet", bits, { decoder: { call: pattern } });

    expect(call("*")).toMatchObject({ cardinality: 1, isEmpty: false, length: 3, toString: "{2}" });
    expect(call("is*")).toEqual({ isEmpty: false });
  });
});

describe("a class with members whose types the app doesn't have", () => {
  const className = "frooky.test.MissingTypes";
  let object: Java.Wrapper;
  beforeAll(() => {
    const missing = "com.example.Missing";
    const text = { returnType: "java.lang.String", argumentTypes: [], implementation: () => "b" };
    const MissingTypes = registerTestClass({
      name: className,
      fields: { before: missing, known: "java.lang.String", later: missing },
      methods: {
        getBefore: { returnType: missing, argumentTypes: [], implementation: () => null },
        getKnown: text,
        getLater: { returnType: missing, argumentTypes: ["int"], implementation: () => null },
      },
    });
    object = MissingTypes.$new();
    object.known.value = "a";
  });

  it("has its other members, and leaves no exception behind for the app", () => {
    expect(javaFields(className).map(({ name }) => name)).toEqual(["known"]);
    expect(isExceptionPending()).toBe(false);
    expect(javaMethods(className).map(({ name }) => name)).toEqual(["getKnown"]);
    expect(isExceptionPending()).toBe(false);
  });

  it("is shown by its other members", () => {
    expect(valueOf(className, object, { decoder: "fields" })).toEqual({ known: "a" });
    expect(valueOf(className, object, { decoder: { call: ["get*"] } })).toEqual({ getKnown: "b" });
  });
});

describe("decoder: fields and call", () => {
  const uri = () => Java.use("java.net.URI").create("https://example.org/path?query");
  const spec = () => Java.use("javax.crypto.spec.IvParameterSpec").$new(javaBytes(1, 2));

  it("shows the named members in their order, with another name and settings of their own", () => {
    const decoder = { fields: [["iv", "bytes", { byteFormat: "hex" }]], call: [["getIV", { decoder: "sha256" }]] };

    expect(JSON.stringify(valueOf("javax.crypto.spec.IvParameterSpec", spec(), { decoder }))).toBe(
      '{"bytes":"0x0102","getIV":{"sha256":"a12871fee210fb8619291eaea194581cbd2531e4b23759d225f6806923f63222"}}',
    );
    expect(JSON.stringify(valueOf("java.net.URI", uri(), { decoder: { call: ["getScheme", ["getHost", "server"]] } }))).toBe(
      '{"getScheme":"https","server":"example.org"}',
    );
  });

  it("shows all fields without names, and all get*() and is*() methods with patterns", () => {
    expect(valueOf("java.net.URI", uri(), { decoder: { call: ["get*", "is*"] } })).toMatchObject({ getHost: "example.org", isAbsolute: true });
    expect(valueOf("java.net.URI", uri(), { decoder: "fields" })).toMatchObject({ host: "example.org", scheme: "https" });
  });

  it("selects members with a wildcard, of which the first choice counts", () => {
    const decoder = { call: [["getHost", "server"], "getH*", "getPor*"] };

    expect(valueOf("java.net.URI", uri(), { decoder })).toEqual({ server: "example.org", getPort: -1 });
  });

  it("reads a method that is no getter, or isn't public, if it is named", () => {
    const cipher = Java.use("javax.crypto.Cipher").getInstance("AES/CBC/PKCS5Padding");
    const key = Java.use("javax.crypto.spec.SecretKeySpec").$new(javaBytes(...new Array(16).fill(1)), "AES");
    cipher.init.overload("int", "java.security.Key").call(cipher, 1, key);

    const decoder = { fields: [["spi", { decoder: { call: [["engineGetBlockSize", "blockSize"]] } }]] };

    expect(valueOf("javax.crypto.Cipher", cipher, { decoder })).toEqual({ spi: { blockSize: 16 } });
    expect(valueOf("java.lang.String", "x", { decoder: { call: ["length"] } })).toBe("x");
  });

  it("shows null for a getter that throws, and for a field with the object itself", () => {
    const builder = Java.use("android.security.keystore.KeyGenParameterSpec$Builder").$new("alias", 1);
    const error = Java.use("java.lang.Exception").$new("failed");

    // getDigests() throws if the spec has none.
    expect(
      valueOf("android.security.keystore.KeyGenParameterSpec", builder.build(), { decoder: { call: ["getKeystoreAlias", "getDigests"] } }),
    ).toEqual({ getKeystoreAlias: "alias", getDigests: null });
    // The cause of an exception without one is the exception.
    expect(valueOf("java.lang.Exception", error, { decoder: { fields: ["cause"] } })).toEqual({ cause: null });
  });

  it("takes one name without a list, and shows a field and a method of the same name if one gets another name", () => {
    const decode = (decoder: DecoderChoice) => valueOf("java.net.URI", uri(), { decoder });

    expect(decode({ call: "getHost" })).toEqual({ getHost: "example.org" });
    expect(decode({ fields: "host", call: [["getHost", "host"]] })).toEqual({ host: "example.org" });
    expect(decode({ fields: [["host", "field"]], call: "getHost" })).toEqual({ field: "example.org", getHost: "example.org" });
  });

  it("calls toString() and hashCode() also if the class only inherits them, but not with a wildcard", () => {
    const warn = spyOn(logger, "warn");
    try {
      const object = Java.use("java.lang.Object").$new();
      const { toString, hashCode } = valueOf("java.lang.Object", object, { decoder: { call: ["toString", "hashCode"] } });

      expect(toString).toBe(object.toString());
      expect(hashCode).toBe(object.hashCode());
      expect(valueOf("java.net.URI", uri(), { decoder: { call: "getClass" } })).toEqual({ getClass: "class java.net.URI" });
      expect(warn).not.toHaveBeenCalled();
      expect(wildcardNames("java.net.URI")).not.toContain("getClass");
    } finally {
      warn.mockRestore();
    }
  });

  it("warns about a method that is missing or needs arguments, and names the others", () => {
    const warn = spyOn(logger, "warn");
    try {
      expect(valueOf("java.net.URI", uri(), { decoder: { call: ["getHost", "resolve"] } })).toEqual({ getHost: "example.org" });
      expect(String(warn.mock.calls[0])).toContain("no method 'resolve' without arguments, only ");
    } finally {
      warn.mockRestore();
    }
  });

  it("applies to the elements of a list and the values of a map", () => {
    const list = Java.use("java.util.ArrayList").$new();
    list.add(uri());
    const map = Java.use("java.util.HashMap").$new();
    map.put("home", uri());
    const decoder = { call: ["getHost"] };

    expect(valueOf("java.util.ArrayList", list, { decoder })).toEqual([typed("java.net.URI", { getHost: "example.org" })]);
    expect(valueOf("java.util.Map", map, { decoder })).toEqual({ home: typed("java.net.URI", { getHost: "example.org" }) });
  });

  it("doesn't call the getters that only a subclass of a class known to frooky declares", () => {
    let called = false;
    const Subclass = registerTestClass({
      name: "frooky.test.WebMessageSubclass",
      superClass: Java.use("android.webkit.WebMessage"),
      methods: {
        $init: {
          returnType: "void",
          argumentTypes: ["java.lang.String"],
          implementation: function (this: Java.Wrapper, data: string) {
            this.$super.$init(data);
          },
        },
        getExtra: {
          returnType: "java.lang.String",
          argumentTypes: [],
          implementation: () => {
            called = true;
            return "extra";
          },
        },
      },
    });

    const decoded = valueOf("android.webkit.WebMessage", Subclass.$new("hello")).value;

    expect(decoded.data).toBe("hello");
    expect("extra" in decoded).toBe(false);
    expect(called).toBe(false);
  });
});
