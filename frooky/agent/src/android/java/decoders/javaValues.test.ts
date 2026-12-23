import Java from "frida-java-bridge";
import { DEFAULT_BASE_DECODER_SETTINGS } from "../../../shared/defaultValues";
import { JavaDecoderResolver } from "./javaDecoderResolver";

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
      const decoder = JavaDecoderResolver.resolveDecoder({ type, settings: DEFAULT_BASE_DECODER_SETTINGS });
      const value = create();
      const first = decoder.decode(value);

      expect(globalReferencesOf(() => expect(decoder.decode(value)).toEqual(first))).toBe(0);
    });
  }
});
