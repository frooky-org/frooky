import { enterHookCode, guardHookCode, leaveHookCode, runAsHookCode } from "./hookCodeGuard";

describe("hookCodeGuard", () => {
  it("lets a thread enter hook code once until it leaves", () => {
    const tid = enterHookCode();
    try {
      expect(tid).toBe(Process.getCurrentThreadId());
      expect(enterHookCode()).toBeUndefined();
    } finally {
      leaveHookCode(tid!);
    }

    const again = enterHookCode();
    expect(again).toBe(Process.getCurrentThreadId());
    leaveHookCode(again!);
  });

  it("runs code as hook code, also inside of hook code and if it throws", () => {
    const isInHookCode = () => {
      const tid = enterHookCode();
      if (tid !== undefined) leaveHookCode(tid);
      return tid === undefined;
    };

    expect(runAsHookCode(() => [isInHookCode(), runAsHookCode(isInHookCode), isInHookCode()])).toEqual([true, true, true]);
    expect(isInHookCode()).toBe(false);
    const fail = () => {
      throw new Error("lookup failed");
    };
    expect(() => runAsHookCode(fail)).toThrow("lookup failed");
    expect(isInHookCode()).toBe(false);
  });

  it("passes the arguments on and returns the result", () => {
    const errors: unknown[] = [];
    const guarded = guardHookCode(
      (a: number, b: number, c: number, d: number) => [a, b, c, d],
      (e) => errors.push(e),
    );

    expect(guarded(1, 2, 3, 4)).toEqual([1, 2, 3, 4]);
    expect(errors).toEqual([]);
  });

  it("skips a nested call on the same thread", () => {
    let innerCalls = 0;
    let skipped = 0;
    const ignoreError = () => {};
    const inner = guardHookCode(
      () => ++innerCalls,
      ignoreError,
      () => void skipped++,
    );
    const outer = guardHookCode(() => inner(), ignoreError);

    expect(outer()).toBeUndefined();
    expect([innerCalls, skipped]).toEqual([0, 1]);
    expect(inner()).toBe(1);
    expect(skipped).toBe(1);
  });

  it("reports an error and lets the thread enter again", () => {
    const errors: unknown[] = [];
    const guarded = guardHookCode(
      (fail: boolean) => {
        if (fail) throw new Error("failed");
        return "done";
      },
      (e) => errors.push(e),
    );

    expect(guarded(true)).toBeUndefined();
    expect(errors.map(String)).toEqual(["Error: failed"]);
    expect(guarded(false)).toBe("done");
  });
});
