import { SameHookCalls, sameHookCallsOf } from "./sameHookCalls";

describe("SameHookCalls", () => {
  it("stays inactive while fewer than two hooks of the declaration are installed", () => {
    const retained: string[] = [];
    const calls = new SameHookCalls<string, string>(
      (a, b) => a === b,
      (v) => (retained.push(v), v),
    );
    calls.addHook();

    expect(calls.canDelegate).toBe(false);
    expect(calls.enter(1, "h1", "self")).toBeUndefined();
    expect(retained).toEqual([]);
    expect(calls.isSuppressed(1, "h2", "self")).toBe(false);
  });

  it("suppresses another overload on the same thread and instance, while allowing other instances, threads and recursive calls", () => {
    const released: string[] = [];
    const calls = new SameHookCalls<string, string>(
      (a, b) => a === b,
      (v) => `ref:${v}`,
      (kept) => released.push(kept),
    );
    calls.addHook();
    calls.addHook();

    const outer = calls.enter(10, "outer", "objA")!;

    expect(calls.isSuppressed(10, "inner", "ref:objA")).toBe(true);
    expect(calls.isSuppressed(10, "inner", "ref:objB")).toBe(false);
    expect(calls.isSuppressed(20, "inner", "ref:objA")).toBe(false);
    expect(calls.isSuppressed(10, "outer", "ref:objA")).toBe(false);

    calls.leave(outer);
    calls.leave(outer);

    expect(released).toEqual(["ref:objA"]);
    expect(calls.isSuppressed(10, "inner", "ref:objA")).toBe(false);
  });

  it("suppresses static overloads on the same thread only", () => {
    const calls = new SameHookCalls<string>();
    calls.addHook();
    calls.addHook();

    const outer = calls.enter(10, "outer")!;

    expect(calls.isSuppressed(10, "inner")).toBe(true);
    expect(calls.isSuppressed(20, "inner")).toBe(false);

    calls.leave(outer);
    expect(calls.isSuppressed(10, "inner")).toBe(false);
  });

  it("suppresses a call to which the outer one jumps, but not one for which the stack is already above it", () => {
    const released: string[] = [];
    const calls = new SameHookCalls<string, string>(
      (a, b) => a === b,
      undefined,
      (kept) => released.push(kept),
    );
    calls.addHook();
    calls.addHook();

    const outer = calls.enter(10, "outer", "objA", ptr(0x1000))!;

    expect(calls.isSuppressed(10, "inner", "objA", ptr(0x0ff0))).toBe(true);
    expect(calls.isSuppressed(10, "inner", "objA", ptr(0x1000))).toBe(true);
    expect(calls.isSuppressed(10, "inner", "objA", ptr(0x1010))).toBe(false);
    calls.leave(outer);
    expect(released).toEqual(["objA"]);
  });

  it("isolates groups by declaration identity and method key", () => {
    const groups = new WeakMap<object, Map<string, SameHookCalls<string>>>();
    const firstDecl = {};
    const secondDecl = {};

    const firstInit = sameHookCallsOf(groups, firstDecl, "instance:init", () => new SameHookCalls());
    const sameFirstInit = sameHookCallsOf(groups, firstDecl, "instance:init", () => new SameHookCalls());
    const firstOther = sameHookCallsOf(groups, firstDecl, "instance:doFinal", () => new SameHookCalls());
    const secondInit = sameHookCallsOf(groups, secondDecl, "instance:init", () => new SameHookCalls());

    expect(sameFirstInit).toBe(firstInit);
    expect(firstOther).not.toBe(firstInit);
    expect(secondInit).not.toBe(firstInit);
  });
});
