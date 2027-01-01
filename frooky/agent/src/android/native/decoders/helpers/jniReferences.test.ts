import Java from "frida-java-bridge";
import type { BaseDecoderSettings, DecoderChoice, SetValue } from "../../../../shared/frookySettings";
import { DEFAULT_BASE_DECODER_SETTINGS } from "../../../../shared/defaultValues";
import { NativeDecoderResolver } from "../../../../shared/native/decoders/framework/nativeDecoderResolver";
import { logger } from "../../../../shared/logger";
import { formatHashCode } from "../../../../shared/utils";
import type { JniEnv } from "../../../java/jni";
import { readByteArray, readJavaString } from "../../../java/jni";
import { javaReference } from "../../../java/javaReference";
import { ANDROID_NATIVE_REGISTRY } from "../framework/androidNativeRegistry";

const decoderFor = (type: string, decoder?: DecoderChoice, settings: Partial<BaseDecoderSettings> = {}) =>
  new NativeDecoderResolver(
    { type, name: "thiz", settings: { ...DEFAULT_BASE_DECODER_SETTINGS, ...settings, decoder } },
    ANDROID_NATIVE_REGISTRY,
  ).resolveDecoder();

const identityHash = (value: Java.Wrapper): string => formatHashCode(Java.use("java.lang.System").identityHashCode(value));

describe("JNI references", () => {
  describe("decoder: objectId", () => {
    it("decodes a JNI reference as the class of its object, with its identity hash code as objectId", () => {
      const value = Java.use("java.math.BigInteger").$new("42");

      expect(decoderFor("jobject", "objectId").decode(value.$h)).toEqual({
        type: "jobject",
        name: "thiz",
        value: "java.math.BigInteger",
        objectId: identityHash(value),
      });
    });

    it("names the class of an object with `objectId: true`, instead of an address that is another one in each call", () => {
      const value = Java.use("java.math.BigInteger").$new("42");

      expect(decoderFor("jobject", undefined, { objectId: true }).decode(value.$h)).toMatchObject({
        value: "java.math.BigInteger",
        objectId: identityHash(value),
      });
      expect(decoderFor("SSL *", undefined, { objectId: true }).decode(ptr(0x1234))).toEqual({ type: "SSL *", name: "thiz", value: "0x1234" });
    });

    it("gives two references to the same object the same objectId", () => {
      const env: JniEnv = Java.vm.getEnv();
      const value = Java.use("java.lang.Object").$new();
      const second = env.newGlobalRef(value.$h);
      const decoder = decoderFor("jobject", "objectId");

      try {
        expect(second).not.toEqual(value.$h);
        expect(decoder.decode(second)).toEqual(decoder.decode(value.$h));
      } finally {
        env.deleteGlobalRef(second);
      }
    });

    it("names a nested class and an array as the events of Java hooks do", () => {
      const entry = Java.use("java.util.AbstractMap$SimpleEntry").$new("key", "value");
      const ints = Java.use("java.lang.reflect.Array").newInstance(Java.use("java.lang.Integer").TYPE.value, 1);

      expect(decoderFor("jobject", "objectId").decode(entry.$h).value).toBe("java.util.AbstractMap.SimpleEntry");
      expect(decoderFor("jintArray", "objectId").decode(ints.$h).value).toBe("int[]");
    });

    it("decodes a NULL reference as null", () => {
      expect(decoderFor("jobject", "objectId").decode(NULL)).toEqual({ type: "jobject", name: "thiz", value: null });
    });

    it("decodes a reference as its address while an exception is pending", () => {
      const env = Java.vm.getEnv();
      const value = Java.use("java.lang.Object").$new();
      const exception = Java.use("java.lang.IllegalStateException").$new("pending");

      env.throw(exception.$h);
      try {
        expect(decoderFor("jobject", "objectId").decode(value.$h)).toEqual({ type: "jobject", name: "thiz", value: value.$h.toString() });
      } finally {
        env.exceptionClear();
      }
    });

    it("doesn't fit a pointer that is no reference to an object", () => {
      const warnSpy = spyOn(logger, "warn");
      try {
        for (const type of ["SSL *", "jmethodID"]) expect(decoderFor(type, "objectId").decode(ptr(0x1234)).value).toBe("0x1234");
        expect(warnSpy.mock.calls.map(([message]) => message)).toEqual([
          "Decoder 'objectId' doesn't fit SSL * 'thiz'",
          "Decoder 'objectId' doesn't fit jmethodID 'thiz'",
        ]);
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  it("decodes a JNI reference without a decoder as its address", () => {
    const value = Java.use("java.lang.Object").$new();

    expect(decoderFor("jobject").decode(value.$h).value).toBe(value.$h.toString());
    expect(decoderFor("jobject").decode(NULL).value).toBeNull();
    expect(decoderFor("jobject").isSliceable).toBe(false);
  });

  describe("a jstring and a jbyteArray", () => {
    const string = (text: string): NativePointer => javaReference(text);
    const bytes = (...values: number[]): NativePointer => javaReference(new Uint8Array(values));
    const valueOf = (type: string, value: NativePointer, decoder?: DecoderChoice, settings?: Partial<BaseDecoderSettings>) =>
      decoderFor(type, decoder, settings).decode(value).value;

    it("are shown by their text and their bytes, as a String and a byte[] in a Java hook", () => {
      expect(["", "Grüezi 📱"].map((text) => valueOf("jstring", string(text)))).toEqual(["", "Grüezi 📱"]);
      expect(valueOf("jstring", string("frooky"), undefined, { maxLength: 3 })).toBe("fro...");
      expect(valueOf("jstring", Java.use("java.lang.String").$new(Java.array("char", ["a", "\0", "b"])).$h)).toBe("a\0b");
      expect([[], [72, 105], [0, 255]].map((values) => valueOf("jbyteArray", bytes(...values)))).toEqual(["", "Hi", "0x00ff"]);
      expect(valueOf("jbyteArray", bytes(72, 105), undefined, { byteFormat: "hex", maxLength: 1 })).toBe("0x48...");
    });

    it("take the decoders of a String and a byte[]", () => {
      const sha256OfHi = "3639efcd08abb273b1619e82e78c29a7df02c1051b1820e99fc395dcaa3326b8";
      expect(["hex", "sha256"].map((decoder) => valueOf("jstring", string("Hi"), decoder as DecoderChoice))).toEqual(["0x4869", sha256OfHi]);
      expect(["hex", "sha256"].map((decoder) => valueOf("jbyteArray", bytes(72, 105), decoder as DecoderChoice))).toEqual(["0x4869", sha256OfHi]);
      expect(valueOf("jstring", string("Hi"), "hex", { maxLength: 1 })).toBe("0x48...");
      expect(valueOf("jstring", string("SGk="), "base64")).toBe("Hi");
      expect(valueOf("jstring", string("Hi"), "objectId")).toBe("java.lang.String");
    });

    it("let a slice select a part of the bytes", () => {
      const decoder = decoderFor("jbyteArray");
      expect(decoder.isSliceable).toBe(true);
      expect(decoder.decode(bytes(65, 66, 67, 68), { offset: 1, length: 2 }).value).toBe("BC");
      expect(decoder.decode(bytes(65, 66), { offset: 1, length: 9 }).value).toBe("B");
      expect(decoderFor("jstring").isSliceable).toBe(false);
    });

    it("are null for NULL, and the address while an exception is pending", () => {
      const warnSpy = spyOn(logger, "warn");
      const env = Java.vm.getEnv();
      const references = { jstring: string("Hi"), jbyteArray: bytes(72, 105) };
      const exception = Java.use("java.lang.IllegalStateException").$new("pending");

      env.throw(exception.$h);
      try {
        for (const [type, reference] of Object.entries(references)) expect(valueOf(type, reference)).toBe(reference.toString());
      } finally {
        env.exceptionClear();
        warnSpy.mockRestore();
      }
      expect(["jstring", "jbyteArray"].map((type) => valueOf(type, NULL))).toEqual([null, null]);
    });
  });

  it("shows a value that is no reference as its address, with one warning", () => {
    const warnSpy = spyOn(logger, "warn");
    const cString = Memory.allocUtf8String("http://example.com");
    const integer = Java.use("java.lang.Integer").$new(42);
    try {
      for (const value of [ptr(42), cString, integer.$h]) {
        for (const type of ["jstring", "jbyteArray"]) expect(decoderFor(type).decode(value).value).toBe(value.toString());
      }
      for (const value of [ptr(42), cString]) expect(decoderFor("jobject", "objectId").decode(value).value).toBe(value.toString());
      expect(decoderFor("jstring", "hex").decode(cString).value).toBe(cString.toString());
      const messages = warnSpy.mock.calls.map(([message]) => String(message));
      expect(messages[0]).toContain("0x2a is no reference to a String");
      expect(messages[1]).toContain("0x2a is no reference to a byte[]");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("decodes what a pointer to a JNI reference points to", () => {
    const value = Java.use("java.lang.Object").$new();
    const out = Memory.alloc(Process.pointerSize);

    expect(decoderFor("jobject *").decode(out).value).toBeNull();
    out.writePointer(value.$h);
    expect(decoderFor("jobject *").decode(out).value).toBe(value.$h.toString());
    expect(decoderFor("jobject *", "objectId").decode(out)).toMatchObject({ value: "java.lang.Object", objectId: identityHash(value) });
  });

  describe("set", () => {
    const create = (type: string, set: SetValue) => ANDROID_NATIVE_REGISTRY.objects!.create!(type, set);

    it("creates a new Java string or byte array for every call", () => {
      const text = create("jstring", "text");
      const references = [text(), text()];
      expect(references[0]).not.toEqual(references[1]);
      expect(references.map((reference) => readJavaString(reference, Infinity))).toEqual(["text", "text"]);
      expect(Array.from(readByteArray(create("jbyteArray", { hex: "00ff" })(), Infinity)[0])).toEqual([0, 255]);
    });

    it("rejects any other value and object", () => {
      expect(() => create("jstring", { hex: "00" })).toThrow("needs text or '~'");
      expect(() => create("jbyteArray", "text")).toThrow("needs { hex: ... }, { base64: ... } or '~'");
      expect(() => create("jobject", "text")).toThrow("can only set it to '~'");
    });
  });
});
