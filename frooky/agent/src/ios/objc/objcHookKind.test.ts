import { DEFAULT_FROOKY_SETTINGS } from "../../shared/defaultValues";
import { collectSkippedHooks } from "../../shared/hook/skippedHooks";
import { logger } from "../../shared/logger";
import { objcHookKind } from "./objcHookKind";

const NO_TYPES = { settings: {}, definitions: {} };

describe("objcHookKind()", () => {
  it("skips NSObject with includeSubclasses, as nearly every class extends it", () => {
    const warnSpy = spyOn(logger, "warn");
    const normalize = (objcClass: string, includeSubclasses: boolean) =>
      objcHookKind().normalizeCollection({ objcClass, includeSubclasses, hooks: ["-description"] }, DEFAULT_FROOKY_SETTINGS, NO_TYPES);

    const { result, skipped } = collectSkippedHooks(() => [
      normalize("NSObject", true),
      normalize("NSObject", false),
      normalize("UIViewController", true),
    ]);
    const messages = warnSpy.mock.calls.map(([message]) => message as string);
    warnSpy.mockRestore();

    expect(result.map((hooks) => hooks.length)).toEqual([0, 1, 1]);
    expect(skipped.map(({ target }) => target)).toEqual([{ objcClass: "NSObject", method: "-description" }]);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("Skipping hook for -[NSObject description]: nearly every class extends it");
  });
});
