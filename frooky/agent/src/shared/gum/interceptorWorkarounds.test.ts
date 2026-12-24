import { logger } from "../logger";
import { letExceptionsPassHooks } from "./interceptorWorkarounds";

describe("letExceptionsPassHooks()", () => {
  // An exception itself is thrown in the integration tests of value-passing-native.
  it("knows how this version of Frida keeps the calls of hooked functions", () => {
    const warnSpy = spyOn(logger, "warn");
    try {
      letExceptionsPassHooks();
      expect(warnSpy.mock.calls).toEqual([]);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
