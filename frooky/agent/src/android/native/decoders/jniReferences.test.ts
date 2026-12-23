import Java from "frida-java-bridge";
import type { SetValue } from "../../../shared/frookySettings";
import { DEFAULT_BASE_DECODER_SETTINGS } from "../../../shared/defaultValues";
import { NativeDecoderResolver } from "../../../shared/native/decoders/nativeDecoderResolver";
import { logger } from "../../../shared/logger";
import { formatHashCode } from "../../../shared/utils";
import type { JniEnv } from "../../java/jni";
import { readByteArray, readJavaString } from "../../java/jni";
import { ANDROID_NATIVE_REGISTRY } from "./androidNativeRegistry";

const decoderFor = (type: string, decoder?: "hashCode") =>
  new NativeDecoderResolver(
    { type, name: "thiz", settings: { ...DEFAULT_BASE_DECODER_SETTINGS, decoder } },
    ANDROID_NATIVE_REGISTRY,
  ).resolveDecoder();

const identityHash = (value: Java.Wrapper): string => formatHashCode(Java.use("java.lang.System").identityHashCode(value));

describe("JNI references", () => {
  describe("decoder: hashCode", () => {
    it("decodes a JNI reference as the class of its object, with its identity hash code as hashCode", () => {
      const value = Java.use("java.math.BigInteger").$new("42");

      expect(decoderFor("jobject", "hashCode").decode(value.$h)).toEqual({
        type: "jobject",
        name: "thiz",
        value: "java.math.BigInteger",
        hashCode: identityHash(value),
      });
    });

    it("gives two references to the same object the same hashCode", () => {
      const env: JniEnv = Java.vm.getEnv();
      const value = Java.use("java.lang.Object").$new();
      const second = env.newGlobalRef(value.$h);
      const decoder = decoderFor("jobject", "hashCode");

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

      expect(decoderFor("jobject", "hashCode").decode(entry.$h).value).toBe("java.util.AbstractMap.SimpleEntry");
      expect(decoderFor("jintArray", "hashCode").decode(ints.$h).value).toBe("int[]");
    });

    it("decodes a NULL reference as null", () => {
      expect(decoderFor("jobject", "hashCode").decode(NULL)).toEqual({ type: "jobject", name: "thiz", value: null });
    });

    it("decodes a reference as its address while an exception is pending", () => {
      const env = Java.vm.getEnv();
      const value = Java.use("java.lang.Object").$new();
      const exception = Java.use("java.lang.IllegalStateException").$new("pending");

      env.throw(exception.$h);
      try {
        expect(decoderFor("jobject", "hashCode").decode(value.$h)).toEqual({ type: "jobject", name: "thiz", value: value.$h.toString() });
      } finally {
        env.exceptionClear();
      }
    });

    it("doesn't fit a pointer that is no reference to an object", () => {
      const warnSpy = spyOn(logger, "warn");
      try {
        for (const type of ["SSL *", "jmethodID"]) expect(decoderFor(type, "hashCode").decode(ptr(0x1234)).value).toBe("0x1234");
        expect(warnSpy.mock.calls.map(([message]) => message)).toEqual([
          "Decoder 'hashCode' doesn't fit SSL * 'thiz'",
          "Decoder 'hashCode' doesn't fit jmethodID 'thiz'",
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
    expect(decoderFor("jobject").sliceRoles).toEqual([]);
  });

  it("decodes what a pointer to a JNI reference points to", () => {
    const value = Java.use("java.lang.Object").$new();
    const out = Memory.alloc(Process.pointerSize);

    expect(decoderFor("jobject *").decode(out).value).toBeNull();
    out.writePointer(value.$h);
    expect(decoderFor("jobject *").decode(out).value).toBe(value.$h.toString());
    expect(decoderFor("jobject *", "hashCode").decode(out)).toMatchObject({ value: "java.lang.Object", hashCode: identityHash(value) });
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
