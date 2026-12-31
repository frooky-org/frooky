import { stackBounds } from "../gum/unsafeContext";
import { sleepMilliseconds } from "../utils";
import type { RunningCall } from "./unwoundCalls";
import { UnwoundCalls } from "./unwoundCalls";

describe("UnwoundCalls", () => {
  // Below what the thread of the test uses now, so that its calls have ended.
  let outerSp: NativePointer;
  let innerSp: NativePointer;

  beforeEach(async () => {
    // An earlier test can go on in a thread of the app, but a timer is always on Frida's own.
    await sleepMilliseconds(1);
    outerSp = stackBounds()!.low.add(0x8000);
    innerSp = outerSp.sub(0x100);
  });

  function record(): {
    calls: UnwoundCalls;
    ended: [name: string, exception: string | undefined][];
    enter: (name: string, sp: NativePointer) => RunningCall;
  } {
    const calls = new UnwoundCalls();
    const ended: [string, string | undefined][] = [];
    const enter = (name: string, sp: NativePointer) => {
      const call = { sp };
      calls.enter(call, { ended: (_, exception) => void ended.push([name, exception?.type]) });
      return call;
    };
    return { calls, ended, enter };
  }

  it("ends the calls that an exception leaves, the innermost first, once their function's caller goes on", () => {
    const { calls, ended, enter } = record();
    const catching = enter("catching", outerSp.add(0x100));
    enter("outer", outerSp);
    enter("inner", innerSp);

    calls.onUnwind(innerSp, () => ({ type: "why" }));
    calls.onUnwind(outerSp, () => ({ type: "why" }));
    expect(ended).toEqual([]);

    expect(calls.leave(catching)).toBe(true);
    expect(ended).toEqual([
      ["inner", "why"],
      ["outer", "why"],
    ]);
  });

  it("forgets the running calls of a hook that is removed", () => {
    const calls = new UnwoundCalls();
    const [removed, kept] = [{ ended() {} }, { ended() {} }];
    const [ofRemoved, ofKept] = [{ sp: innerSp }, { sp: outerSp }];
    calls.enter(ofRemoved, removed);
    calls.enter(ofKept, kept);

    calls.forget(removed);

    expect([calls.leave(ofRemoved), calls.leave(ofKept)]).toEqual([false, true]);
  });

  it("ends a call without an exception that caught it itself", async () => {
    const { calls, ended, enter } = record();
    enter("outer", outerSp);
    enter("inner", innerSp);

    calls.onThrow(innerSp.sub(0x10), () => ({ type: "why" }));
    calls.onCatch(innerSp.add(0x10), true);
    for (let i = 0; i < 100 && ended.length < 2; i++) await sleepMilliseconds(5);

    expect(ended).toEqual([
      ["inner", "why"],
      ["outer", undefined],
    ]);
  });

  // Without a jailbreak, frooky sees no catch, and only looks where the thread is.
  const itSeeingCatches = Process.codeSigningPolicy === "required" ? it.skip : it;
  itSeeingCatches("ends the calls that an exception is about to leave at the end of the session, but not those that go on", () => {
    const { calls, ended, enter } = record();
    enter("running", outerSp.add(0x100));
    const catching = enter("catching", outerSp);
    enter("inner", innerSp);
    calls.onThrow(innerSp.sub(0x10), () => ({ type: "caught" }));
    calls.onCatch(innerSp.add(0x10), true);
    enter("thrown", innerSp);
    calls.onUnwind(innerSp, () => ({ type: "why" }));

    calls.endThrown();
    calls.endThrown();

    expect(ended).toEqual([
      ["inner", "caught"],
      ["thrown", "why"],
    ]);
    expect(calls.leave(catching)).toBe(true);
  });

  it("leaves a call that returns after all, e.g. as only its stack was read", async () => {
    const { calls, ended, enter } = record();
    const call = enter("call", outerSp);

    calls.onUnwind(outerSp, () => undefined);
    expect(calls.leave(call)).toBe(true);
    await sleepMilliseconds(30);
    expect(ended).toEqual([]);
  });

  it("tells each call when the exception is thrown, once", () => {
    const { calls } = record();
    const thrown: string[] = [];
    calls.enter({ sp: outerSp }, { thrown: () => thrown.push("outer"), ended: () => {} });

    // The unwinder looks at each call twice.
    calls.onUnwind(outerSp, () => ({ type: "why" }));
    calls.onUnwind(outerSp, () => ({ type: "why" }));
    expect(thrown).toEqual(["outer"]);
    calls.endThrown();
  });
});
