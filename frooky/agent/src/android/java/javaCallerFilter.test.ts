import Java from "frida-java-bridge";
import type { CallerFilter } from "../../shared/frookySettings";
import { compileCallerFilter } from "../../shared/hook/callerFilter";
import { readJavaStack } from "../androidStackTrace";
import { forgetMethods, hasMatchingCaller, nameOfFrame, onMethodNamesChanged } from "./javaCallerFilter";
import { installJavaHook, revertJavaHook } from "./javaBridgeWorkarounds";
import { captureThrowable, findsKnownMethod, jniFunctions, stackMethods } from "./jni";

// Runs fn with a new stack of the main thread, which has Looper.loop().
function withMainStack<T>(fn: (throwable: NativePointer) => T): Promise<T> {
  return new Promise((resolve, reject) =>
    Java.scheduleOnMainThread(() => {
      const throwable = captureThrowable();
      try {
        resolve(fn(throwable));
      } catch (e) {
        reject(e);
      } finally {
        Java.vm.getEnv().deleteGlobalRef(throwable);
      }
    }),
  );
}

// Whether the filter matches a caller on a new stack, and whether the text of the stack was read for it.
function check(filter: CallerFilter): Promise<[found: boolean | undefined, readText: boolean]> {
  return withMainStack((throwable) => {
    let readText = false;
    const found = hasMatchingCaller(throwable, compileCallerFilter(filter), (unread) => {
      readText = true;
      return readJavaStack(unread).frames;
    });
    return [found, readText];
  });
}

// The results of check() for each filter, one after the other, if no method was known before. frooky also forgets them some time
// after a method is unhooked, e.g. by an earlier test, and then it reads the text once more.
async function checkInTurn(...filters: CallerFilter[]): Promise<[found: boolean | undefined, readText: boolean][]> {
  for (;;) {
    forgetMethods();
    let isForgotten = false;
    const stop = onMethodNamesChanged((_names, method) => (isForgotten ||= method === undefined));
    // It is also called right away.
    isForgotten = false;
    try {
      const results = [];
      for (const filter of filters) results.push(await check(filter));
      if (!isForgotten) return results;
    } finally {
      stop();
    }
  }
}

describe("stackMethods()", () => {
  it("has one method per frame of the text, and the same one for the same name on another stack", async () => {
    const read = () => withMainStack((throwable) => ({ methods: stackMethods(throwable)!, names: readJavaStack(throwable).frames.map(nameOfFrame) }));
    const [first, second] = [await read(), await read()];

    expect(first.names).toContain("android.os.Looper.loop");
    expect(first.methods).toHaveLength(first.names.length);
    const loopOf = ({ methods, names }: typeof first) => methods[names.indexOf("android.os.Looper.loop")];
    expect(loopOf(first)).toBe(loopOf(second));
  });

  it("has none once the text of the stack was read", async () => {
    const methods = await withMainStack((throwable) => {
      readJavaStack(throwable);
      return stackMethods(throwable);
    });
    expect(methods).toBeUndefined();
  });
});

describe("findsKnownMethod()", () => {
  it("finds the method that throws, also while it is hooked", () => {
    expect(findsKnownMethod()).toBe(true);

    const method = Java.use("java.util.Optional").get.overload() as Java.Method;
    installJavaHook(method, function (this: Java.Wrapper) {
      return this.get();
    });
    try {
      expect(findsKnownMethod()).toBe(true);
    } finally {
      revertJavaHook(method);
    }
  });

  it("doesn't find it if ART stores the positions in the code before the methods", () => {
    const { arrayRegions } = jniFunctions(Java.vm.getEnv());
    const readLongs = arrayRegions.long;
    arrayRegions.long = ((env: NativePointer, array: NativePointer, start: number, count: number, buffer: NativePointer) =>
      readLongs(env, array, start + count, count, buffer)) as unknown as typeof readLongs;
    try {
      expect(findsKnownMethod()).toBe(false);
    } finally {
      arrayRegions.long = readLongs;
    }
  });
});

describe("hasMatchingCaller()", () => {
  beforeEach(() => forgetMethods());

  it("reads the text of a stack only until it knows the methods on it, also for another filter", async () => {
    const loop = { equals: "android.os.Looper.loop" };
    expect(await checkInTurn(loop, loop, { contains: "matches.nothing" }, { startsWith: "android.app.ActivityThread." })).toEqual([
      [true, true],
      [true, false],
      [false, false],
      [true, false],
    ]);
  });

  it("reads the text again after forgetMethods()", async () => {
    const loop = { equals: "android.os.Looper.loop" };
    await check(loop);
    forgetMethods();
    expect(await check(loop)).toEqual([true, true]);
  });

  it("leaves out the innermost frame, the hooked method of a Java hook", async () => {
    const innermost = await withMainStack((throwable) => nameOfFrame(readJavaStack(throwable).frames[0]));
    expect(await checkInTurn({ equals: innermost }, { equals: innermost })).toEqual([
      [false, true],
      [false, false],
    ]);
  });

  it("checks the text if the methods of the stack can't be read", async () => {
    const found = await withMainStack((throwable) => {
      const { frames } = readJavaStack(throwable);
      return hasMatchingCaller(throwable, compileCallerFilter({ equals: "android.os.Looper.loop" }), () => frames);
    });
    expect(found).toBe(true);
  });
});
