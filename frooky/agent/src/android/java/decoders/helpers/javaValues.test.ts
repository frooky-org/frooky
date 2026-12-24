import Java from "frida-java-bridge";
import { DEFAULT_BASE_DECODER_SETTINGS } from "../../../../shared/defaultValues";
import { JavaDecoderResolver } from "../javaDecoderResolver";
import { useClassObject } from "./javaValues";

function javaList(...elements: unknown[]): Java.Wrapper {
  const list = Java.use("java.util.ArrayList").$new();
  for (const element of elements) list.add(element);
  return list;
}

function globalReferencesOf(run: () => unknown): number {
  const script = Script as unknown as { bindWeak: (value: unknown, onRelease: () => void) => number };
  const { bindWeak } = script;
  let count = 0;
  script.bindWeak = (value, onRelease) => {
    count++;
    return bindWeak.call(script, value, onRelease);
  };
  try {
    run();
  } finally {
    script.bindWeak = bindWeak;
  }
  return count;
}

describe("the references to Java objects", () => {
  const uuid = () => Java.use("java.util.UUID").randomUUID();
  const intent = () => Java.use("android.content.Intent").$new("android.intent.action.VIEW");
  const digest = () => Java.use("java.security.MessageDigest").getInstance("SHA-256");
  const values: [type: string, create: () => Java.Wrapper][] = [
    ["android.content.Intent", intent],
    ["java.util.ArrayList", () => javaList(uuid(), uuid(), intent())],
    ["java.security.MessageDigest", digest],
    ["java.lang.Object", () => Java.use("java.util.Random").$new()],
  ];

  for (const [type, create] of values) {
    it(`are no global ones for a ${type}, as Frida deletes those later and lets the app wait`, () => {
      const decoder = new JavaDecoderResolver({ type, settings: DEFAULT_BASE_DECODER_SETTINGS }).resolveDecoder();
      const value = create();
      const first = decoder.decode(value);

      expect(globalReferencesOf(() => expect(decoder.decode(value)).toEqual(first))).toBe(0);
    });
  }
});

// A library of Android that apps don't have by default.
const newLoader = (): Java.ClassFactory =>
  Java.ClassFactory.get(Java.use("dalvik.system.PathClassLoader").$new("/system/framework/android.test.base.jar", null));

describe("useClassObject()", () => {
  it("finds the class of each class loader, also if they have the same name", () => {
    const classes = [newLoader(), newLoader()].map((factory) => factory.use("junit.framework.TestSuite").class);

    const found = classes.map((javaClass) => useClassObject(javaClass).class);

    expect(found.map((javaClass) => javaClass.getName())).toEqual(["junit.framework.TestSuite", "junit.framework.TestSuite"]);
    expect(found.map((javaClass, i) => javaClass.equals(classes[i]))).toEqual([true, true]);
  });
});

describe("an object whose superclass only another class loader has", () => {
  let object: Java.Wrapper;
  beforeAll(() => {
    object = newLoader().use("junit.framework.ComparisonFailure").$new("message", "expected", "actual");
  });

  const valueOf = (settings = {}): any =>
    new JavaDecoderResolver({ type: "java.lang.Object", settings: { ...DEFAULT_BASE_DECODER_SETTINGS, ...settings } }).resolveDecoder().decode(object)
      .value;

  it("is shown by what frooky knows about its other superclasses", () => {
    expect(valueOf()).toEqual({ type: "junit.framework.ComparisonFailure", value: { message: "message", cause: null } });
  });

  it("is shown by its fields and methods, also those of the superclasses", () => {
    const fields = valueOf({ decoder: { fields: ["fExpected", "detailMessage"] } });
    const called = valueOf({ decoder: { call: ["getLocalizedMessage"] } });

    expect(fields).toEqual({ fExpected: "expected", detailMessage: "message" });
    expect(Object.keys(called)).toEqual(["getLocalizedMessage"]);
  });
});
