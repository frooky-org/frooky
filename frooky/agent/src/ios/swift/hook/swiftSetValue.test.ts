import type { Param } from "../../../shared/decoders/framework/decodable";
import type { AgentContext } from "../../../shared/hook/agentContext";
import { filteredCallCount } from "../../../shared/hook/hook";
import type { SwiftHookDeclaration } from "../../../shared/hook/hookDeclaration";
import { isWaiting } from "../../../shared/hook/hookManager";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../../shared/defaultValues";
import type { SetValue } from "../../../shared/frookySettings";
import type { InputSwiftParam } from "../../../shared/input/inputSwiftHookCollection";
import { normalizeInputSwiftParams } from "../../../shared/input/inputSwiftHookCollection";
import { logger } from "../../../shared/logger";
import type { PlatformStackTrace } from "../../../shared/platformStackTrace";
import { sleepMilliseconds } from "../../../shared/utils";
import type { SwiftMethodSignature } from "../swiftMethodDeclaration";
import type { SwiftHook } from "./swiftHook";
import type { SwiftHookEvent } from "./swiftHookEvent";
import { SwiftHookManager } from "./swiftHookManager";
import { planSwiftValueChanges } from "./swiftSetValue";

const TARGET_APP = Process.mainModule.name;
const CATALOG = `${TARGET_APP}.MastgAbiCatalog`;
const stackTrace: PlatformStackTrace = { build: () => ({ java: [], native: [] }) };
const LONG_TEXT = "a text that is too long for the two words of a String: ü 🔑";
// The first call of a framework takes seconds in a Simulator that has just started.
const TIMEOUT_MS = 40_000;

const declarationOf = (swiftType: string, method: string, params?: InputSwiftParam[], returnSet?: SetValue): SwiftHookDeclaration => ({
  swiftType,
  method,
  hookSettings: DEFAULT_HOOK_SETTINGS,
  decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
  ...(params && { params: normalizeInputSwiftParams(params, DEFAULT_DECODER_SETTINGS) }),
  ...(returnSet !== undefined && { returns: { ...DEFAULT_DECODER_SETTINGS, set: returnSet } }),
});

type Recorded = { events: SwiftHookEvent[]; warnings: string[]; result: number };

// Calls `caller`, a method of the app without arguments that calls the hooked one, `count` times.
async function record(declaration: SwiftHookDeclaration, caller: string, { count = 1, callerType = CATALOG } = {}): Promise<Recorded> {
  const events: SwiftHookEvent[] = [];
  const manager = new SwiftHookManager(stackTrace, { addEventToLog: (event: SwiftHookEvent) => events.push(event) } as unknown as AgentContext);
  const resolveOne = async (wanted: SwiftHookDeclaration): Promise<SwiftHook> => {
    const [resolution] = await manager.resolveHooks([wanted]);
    const hooks = await resolution;
    if (!hooks || isWaiting(hooks) || hooks.length !== 1) throw new Error(`${wanted.swiftType} ${wanted.method} isn't one method`);
    return hooks[0];
  };
  const [hook, callingHook] = [await resolveOne(declaration), await resolveOne(declarationOf(callerType, caller))];
  const warnSpy = spyOn(logger, "warn");
  const errorSpy = spyOn(logger, "error");
  const call = new NativeFunction(callingHook.address, "int64", []);
  const seenCalls = () => events.length + filteredCallCount(hook);
  try {
    expect(manager.registerHooks([hook])).toBe(1);
    // A new hook only takes effect once no thread runs a JavaScript callback.
    while (seenCalls() === 0) {
      call();
      await sleepMilliseconds(5);
    }
    events.length = 0;
    const filtered = filteredCallCount(hook);
    let result = 0;
    for (let i = 0; i < count; i++) result = Number(call());
    // An `async` method completes later.
    while (seenCalls() - filtered < count) await sleepMilliseconds(5);
    expect(errorSpy.mock.calls).toEqual([]);
    return { events, warnings: warnSpy.mock.calls.map(([message]) => String(message)), result };
  } finally {
    manager.unregisterHooks([hook]);
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  }
}

const shownArgs = ({ argsIn }: SwiftHookEvent) => argsIn!.map(({ originalValue, value }) => [originalValue, value]);

describe("set in Swift hooks", () => {
  // `caller` returns 1 if it gets back what it passed.
  const ARGUMENTS: [method: string, type: string, caller: string, original: unknown, set: SetValue][] = [
    ["passInt", "Int", "callInt", "723401728380766721", -7],
    ["passInt8", "Int8", "callInt8", -2, 127],
    ["passInt16", "Int16", "callInt16", -4, -32768],
    ["passInt32", "Int32", "callInt32", -3, 2147483647],
    ["passUInt8", "UInt8", "callUInt8", 250, 1],
    ["passUInt", "UInt", "callUInt", "9946773765235542529", 5],
    ["passBool", "Bool", "callBool", true, false],
    ["passDouble", "Double", "callDouble", 1.5, -0.25],
    ["passFloat", "Float", "callFloat", 2.5, 0.5],
    ["passString", "String", "callString", "frooky", "patched"],
    ["passString", "String", "callString", "frooky", ""],
    ["passString", "String", "callString", "frooky", LONG_TEXT],
    ["passOptionalInt", "Int?", "callOptionalInt", "723401728380766721", 9],
    ["passOptionalInt", "Int?", "callOptionalInt", "723401728380766721", null],
    ["passOptionalInt", "Int?", "callOptionalIntNone", null, 9],
    ["passOptionalInt32", "Int32?", "callOptionalInt32None", null, -5],
    ["passOptionalInt32", "Int32?", "callOptionalInt32", -3, null],
    ["passOptionalDouble", "Double?", "callOptionalDouble", 1.5, 0.75],
    ["passOptionalString", "String?", "callOptionalString", "frooky", LONG_TEXT],
    ["passOptionalString", "String?", "callOptionalString", "frooky", null],
    ["passOptionalString", "String?", "callOptionalStringNone", null, "patched"],
  ];

  for (const [method, type, caller, original, set] of ARGUMENTS) {
    it(
      `gives ${method}() ${JSON.stringify(set)} instead of what ${caller}() passes`,
      async () => {
        const { events, warnings, result } = await record(declarationOf(CATALOG, method, [[type, "value", { set }]]), caller);

        expect(warnings).toEqual([]);
        expect(events.map(shownArgs)).toEqual([[[original, set]]]);
        expect(events[0].returnValue!.value).toEqual(set);
        expect(result).toBe(0);
      },
      TIMEOUT_MS,
    );

    it(
      `returns ${JSON.stringify(set)} from ${method}() to ${caller}()`,
      async () => {
        const { events, warnings, result } = await record(declarationOf(CATALOG, method, undefined, set), caller);

        expect(warnings).toEqual([]);
        expect(events.map(({ returnValue }) => [returnValue!.originalValue, returnValue!.value])).toEqual([[original, set]]);
        expect(events[0].argsIn![0].value).toEqual(original);
        expect(result).toBe(0);
      },
      TIMEOUT_MS,
    );
  }

  it("gives an Optional Bool a nil of its own", () => {
    const type = "Swift.Optional<Swift.Bool>";
    const signature = { argTypeNames: [type, type, type], retTypeName: "()" } as SwiftMethodSignature;
    const params = [null, false, true].map((set): Param => ({ type, direction: "in", settings: { ...DEFAULT_DECODER_SETTINGS, set } }));

    const { args } = planSwiftValueChanges("a method", params, undefined, signature);

    expect(args.map(({ value, writes }) => [value, writes[0].bits])).toEqual([
      [null, ptr(2)],
      [false, ptr(0)],
      [true, ptr(1)],
    ]);
  });

  it(
    "gives a method another value for an enum of C",
    async () => {
      const params: InputSwiftParam[] = ["URL", ["URLRequest.CachePolicy", "cachePolicy", { set: 3 }], "Double"];
      const returns = { ...DEFAULT_DECODER_SETTINGS, decoder: { call: "cachePolicy" } };
      const declaration = { ...declarationOf("Foundation.URLRequest", "init(url:cachePolicy:timeoutInterval:)", params), returns };

      const { events, warnings } = await record(declaration, "callURLRequest", { callerType: `${TARGET_APP}.MastgSwiftApis` });

      expect(warnings).toEqual([]);
      expect(shownArgs(events[0])[1]).toEqual([1, 3]);
      expect(events[0].returnValue!.value).toEqual({ cachePolicy: 3 });
    },
    TIMEOUT_MS,
  );

  it(
    "returns a value of another type than the first argument",
    async () => {
      const { events, result } = await record(declarationOf(CATALOG, "passBoolStringDouble", undefined, 0.25), "callBoolStringDouble");

      expect(events.map(({ returnValue }) => [returnValue!.originalValue, returnValue!.value])).toEqual([[1.5, 0.25]]);
      expect(result).toBe(0);
    },
    TIMEOUT_MS,
  );

  it(
    "doesn't change the return value of a call that the returnFilter drops",
    async () => {
      const returns = { ...DEFAULT_DECODER_SETTINGS, set: 5, returnFilter: { equals: 1 } };

      const { events, result } = await record({ ...declarationOf(CATALOG, "passInt"), returns }, "callInt");

      expect([events, result]).toEqual([[], 1]);
    },
    TIMEOUT_MS,
  );

  it(
    "gives each argument its own registers",
    async () => {
      const params: InputSwiftParam[] = [
        ["Bool", "flag", { set: false }],
        ["String", "text", { set: LONG_TEXT }],
        ["Double", "ratio", { set: 0.5 }],
      ];
      const { events } = await record(declarationOf(CATALOG, "passBoolStringDouble", params), "callBoolStringDouble");

      expect(events.map(shownArgs)).toEqual([
        [
          [true, false],
          ["frooky", LONG_TEXT],
          [1.5, 0.5],
        ],
      ]);
      expect(events[0].returnValue!.value).toBe(0.5);
    },
    TIMEOUT_MS,
  );

  it(
    "changes an `inout` argument before the call",
    async () => {
      const { events, result } = await record(declarationOf(CATALOG, "passInout", [["inout Int", "value", { set: 5 }]]), "callInout");

      expect(events.map(shownArgs)).toEqual([[["723401728380766721", 5]]]);
      expect([events[0].returnValue!.value, result]).toEqual([5, 0]);
    },
    TIMEOUT_MS,
  );

  it(
    "changes an `inout` argument after the call",
    async () => {
      // The caller returns 1 if its variable is int(2).
      const set = { $integer: "723401728380766722" };
      const params: InputSwiftParam[] = [["inout Int", "value", { direction: "out", set: 5 }]];
      const { events, result } = await record(declarationOf(CATALOG, "passInoutIncrement", params), "callInoutIncrement");

      expect(events.map(({ argsOut }) => argsOut!.map(({ originalValue, value }) => [originalValue, value]))).toEqual([[[set.$integer, 5]]]);
      expect(result).toBe(0);
    },
    TIMEOUT_MS,
  );

  it(
    "gives an `async` method another argument, and says that it can't change its result",
    async () => {
      const { events, warnings } = await record(declarationOf(CATALOG, "passAsync", [["Int", "value", { set: 5 }]], 6), "callAsync");

      expect(events.map(shownArgs)).toEqual([[["723401728380766721", 5]]]);
      expect(events[0].returnValue!.value).toBe(5);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("'set' of the return value frooky can't change the result of an `async` method");
    },
    TIMEOUT_MS,
  );

  it(
    "makes a method throw by its argument, and changes no result then",
    async () => {
      const params: InputSwiftParam[] = [
        ["Int", "value"],
        ["Bool", "fail", { set: true }],
      ];
      const { events, result } = await record(declarationOf(CATALOG, "passThrowing", params, 6), "callThrowingReturns");

      expect(events.map(({ exception, returnValue }) => [exception?.type, returnValue])).toEqual([[`${TARGET_APP}.MastgAbiError`, undefined]]);
      expect(result).toBe(0);
    },
    TIMEOUT_MS,
  );

  it(
    "keeps the app alive when it stores and frees its texts many times",
    async () => {
      const count = 2000;
      for (const text of ["patched", LONG_TEXT]) {
        const passed = await record(declarationOf(CATALOG, "passString", [["String", "value", { set: text }]], text), "callString", { count });
        expect(passed.events).toHaveLength(count);
        // An initializer takes over its argument, and the object frees it.
        const stored = await record(declarationOf(`${TARGET_APP}.MastgSafe`, "init(pin:)", [["String", "pin", { set: text }]]), "callPrivateMethod", {
          count,
          callerType: `${TARGET_APP}.MastgSwiftApis`,
        });
        expect(stored.events).toHaveLength(count);
        // The method of the app compares the stored pin with "1234".
        expect(stored.result).toBe(0);
        // Returns a new text that only the caller has, which the hook frees in its place.
        const returned = await record(
          declarationOf("Foundation.URL", "$s10Foundation3URLV10MASTestAppE11mastgSigned4withS2S_tF", undefined, text),
          "callExtension",
          {
            count,
            callerType: `${TARGET_APP}.MastgSwiftApis`,
          },
        );
        expect(returned.events).toHaveLength(count);
        expect(returned.result).toBe(Array.from(text).length);
      }
    },
    TIMEOUT_MS,
  );

  const REJECTED: [method: string, params: InputSwiftParam[], caller: string, warning: string][] = [
    ["passInt", [["Int", "value", { set: "text" }]], "callInt", "needs a number"],
    ["passInt8", [["Int8", "value", { set: 128 }]], "callInt8", "is out of the range -128 to 127"],
    ["passBool", [["Bool", "value", { set: 1 }]], "callBool", "needs true or false"],
    ["passString", [["String", "value", { set: 7 }]], "callString", "needs a text"],
    ["passString", [["String", "value", { set: null }]], "callString", "only an Optional can be nil"],
    ["passData", [["Data", "value", { set: "text" }]], "callData", "a Swift hook can only set numbers, `Bool` and `String`"],
    ["passNineInts", [...Array(8).fill("Int"), ["Int", "last", { set: 7 }]], "callNineInts", "it is passed on the stack"],
  ];

  for (const [method, params, caller, warning] of REJECTED) {
    it(
      `leaves the call of ${method}() as it is, with a warning, if ${warning}`,
      async () => {
        const { events, warnings, result } = await record(declarationOf(CATALOG, method, params), caller);

        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain(warning);
        expect(events.map(({ argsIn }) => argsIn!.some((arg) => "originalValue" in arg))).toEqual([false]);
        expect(result).toBe(1);
      },
      TIMEOUT_MS,
    );
  }
});
