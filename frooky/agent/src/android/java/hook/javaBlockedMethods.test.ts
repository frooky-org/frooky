import { DEFAULT_DECODER_SETTINGS, DEFAULT_FROOKY_SETTINGS } from "../../../shared/defaultValues";
import type { InputJavaHookCollection } from "../../../shared/input/inputJavaHookCollection";
import { normalizeJavaHook } from "../../../shared/input/inputJavaHookCollection";
import { collectSkippedHooks } from "../../../shared/hook/skippedHooks";
import { logger } from "../../../shared/logger";
import { filterBlockedMethods, warnBlockedMethod } from "./javaBlockedMethods";

describe("filterBlockedMethods()", () => {
  let warnSpy: Mock;

  beforeEach(() => {
    warnSpy = spyOn(logger, "warn");
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  const warnings = () => warnSpy.mock.calls.map((call) => String(call[0]));
  const hooksOf = (javaClass: string, hooks: InputJavaHookCollection["hooks"]) =>
    hooks
      .map((hook) => normalizeJavaHook(javaClass, hook, DEFAULT_FROOKY_SETTINGS))
      .map(filterBlockedMethods)
      .filter((hook) => hook !== null);

  it("skips a method the hook breaks the app on", () => {
    expect(hooksOf("java.lang.String", ["$init", "equals"]).map((hook) => hook.method)).toEqual(["equals"]);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain("Skipping hook for java method '$init' from class 'java.lang.String': ART runs a String constructor");
    expect(warnings()[0]).toContain("Hook the newStringFrom* methods of java.lang.StringFactory instead.");
  });

  it("skips java.lang.Object.$init", () => {
    expect(hooksOf("java.lang.Object", ["$init"]).map((hook) => hook.method)).toEqual([]);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain("Skipping hook for java method '$init' from class 'java.lang.Object'");
  });

  it("skips java.lang.Object.getClass, and keeps the other methods of java.lang.Object", () => {
    expect(hooksOf("java.lang.Object", ["getClass", "hashCode"]).map((hook) => hook.method)).toEqual(["hashCode"]);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain("Skipping hook for java method 'getClass' from class 'java.lang.Object'");
  });

  it("skips the methods that load a library for their caller's class loader, and keeps those that take a class loader", () => {
    const loadsFor = (javaClass: string, ...params: string[]) =>
      hooksOf(javaClass, [
        { method: "load", params },
        { method: "loadLibrary", params },
      ]);

    expect(loadsFor("java.lang.System", "java.lang.String")).toEqual([]);
    expect(loadsFor("java.lang.Runtime", "java.lang.String")).toEqual([]);
    expect(warnings().map((warning) => warning.split(":")[0])).toEqual([
      "Skipping hook for java method 'load' from class 'java.lang.System'",
      "Skipping hook for java method 'loadLibrary' from class 'java.lang.System'",
      "Skipping hook for java method 'load(java.lang.String)' from class 'java.lang.Runtime'",
      "Skipping hook for java method 'loadLibrary(java.lang.String)' from class 'java.lang.Runtime'",
    ]);
    expect(loadsFor("java.lang.Runtime", "java.lang.String", "java.lang.ClassLoader").map((hook) => hook.method)).toEqual(["load", "loadLibrary"]);
  });

  it("matches the class by its full name", () => {
    expect(hooksOf("com.example.String", ["$init"]).map((hook) => hook.method)).toEqual(["$init"]);
  });

  it("skips a hook on a blocked overload, and keeps one on another overload of the method", () => {
    const hooks = hooksOf("java.lang.Class", [
      { method: "forName", params: ["java.lang.String"] },
      { method: "forName", params: ["java.lang.String", "boolean", "java.lang.ClassLoader"] },
    ]);

    expect(hooks.map((hook) => hook.params!.map((param) => param.type))).toEqual([["java.lang.String", "boolean", "java.lang.ClassLoader"]]);
    expect(warnings()).toEqual([
      "Skipping hook for java method 'forName(java.lang.String)' from class 'java.lang.Class': it uses its caller's class loader, which the hook turns into the boot class loader, so it doesn't find the app's classes.",
    ]);
  });

  it("leaves a hook on every overload of a partly blocked method to the resolver", () => {
    expect(hooksOf("java.lang.Class", ["forName"]).map((hook) => hook.method)).toEqual(["forName"]);
    expect(warnings()).toEqual([]);
  });

  it("skips every method of java.lang.Object with includeSubclasses, as every class extends it", () => {
    const params = [{ type: "[B", direction: "in" as const, settings: DEFAULT_DECODER_SETTINGS }];
    const hook = { ...hooksOf("java.lang.Object", ["toString"])[0], includeSubclasses: true };

    const { result, skipped } = collectSkippedHooks(() => [hook, { ...hook, params }].map(filterBlockedMethods));

    expect(result).toEqual([null, null]);
    expect(skipped.map(({ target }) => target)).toEqual([
      { javaClass: "java.lang.Object", method: "toString" },
      { javaClass: "java.lang.Object", method: "toString", params: ["byte[]"] },
    ]);
    expect(warnings()[0]).toContain("Skipping hook for java method 'toString' from class 'java.lang.Object': every Java class extends it");
  });

  it("names the types of a skipped overload as in Java", () => {
    const params = ["[B", "[Ljava.lang.String;"];
    const blocked = { javaClass: "a.Foo", method: "update", params, reason: "it crashes" };

    const { skipped } = collectSkippedHooks(() => warnBlockedMethod("a.Foo", "update", blocked, params));

    expect(skipped.map(({ target }) => target)).toEqual([{ javaClass: "a.Foo", method: "update", params: ["byte[]", "java.lang.String[]"] }]);
  });
});
