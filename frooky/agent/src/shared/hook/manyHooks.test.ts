import { logger } from "../logger";
import { warnAboutManyHooks } from "./manyHooks";

describe("warnAboutManyHooks()", () => {
  function warningsOf(...found: [hooks: number, inherited: number, overriding: number][]): string[] {
    const declaration = {};
    const warnSpy = spyOn(logger, "warn");
    try {
      for (const [hooks, inherited, overriding] of found) {
        warnAboutManyHooks(declaration, "Store.*", { hooks, inherited, overriding }, "name the package", "hooks.yaml");
      }
      return warnSpy.mock.calls.map(([message]) => message as string);
    } finally {
      warnSpy.mockRestore();
    }
  }

  it("says nothing about up to 100 hooks", () => {
    expect(warningsOf([100, 0, 0])).toEqual([]);
  });

  it("says where the methods are, and what to do", () => {
    expect(warningsOf([620, 619, 0])).toEqual([
      "'Store.*' hooks 620 methods, 619 of them inherited. That many can slow the app down: name the methods that you need (hooks.yaml)",
    ]);
    expect(warningsOf([500, 10, 480])).toEqual([
      "'Store.*' hooks 500 methods, 10 of them inherited, 480 of them in subclasses or implementations. That many can slow the app down: name the package (hooks.yaml)",
    ]);
  });

  it("adds up what several lookups find, and warns once", () => {
    expect(warningsOf([60, 0, 60], [50, 0, 50], [200, 0, 200])).toEqual([
      "'Store.*' hooks 110 methods, 110 of them in subclasses or implementations. That many can slow the app down: name the package (hooks.yaml)",
    ]);
  });
});
