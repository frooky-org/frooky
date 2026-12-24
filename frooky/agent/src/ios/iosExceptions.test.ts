import ObjC from "frida-objc-bridge";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../shared/defaultValues";
import { onCallGroupClosed, openCallGroupOfThread } from "../shared/event/callGroup";
import type { AgentContext } from "../shared/hook/agentContext";
import type { InputParam } from "../shared/inputParsing/inputDecodableTypes";
import { normalizeInputParams, normalizeInputReturn } from "../shared/inputParsing/inputDecodableTypes";
import type { NativeHook } from "../shared/native/hook/nativeHook";
import type { NativeHookEvent } from "../shared/native/hook/nativeHookEvent";
import { NativeHookManager } from "../shared/native/hook/nativeHookManager";
import { watchExceptions } from "./iosExceptions";
import type { PlatformStackTrace } from "../shared/platformStackTrace";
import { addressHashCode, sleepMilliseconds } from "../shared/utils";
import type { ObjcHook } from "./objc/hook/objcHook";
import type { ObjcHookEvent } from "./objc/hook/objcHookEvent";
import type { ObjcHookMechanism } from "./objc/hook/objcHookManager";
import { ObjcHookManager } from "./objc/hook/objcHookManager";

const stackTrace: PlatformStackTrace = { build: () => ({ javaStackTrace: [], nativeStackTrace: [] }) };
const nsString = (text: string): ObjC.Object => ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String(text));
const initInvocation = new NativeFunction(Module.getGlobalExportByName("objc_msgSend"), "pointer", [
  "pointer",
  "pointer",
  "pointer",
  "pointer",
  "pointer",
]);

const newException = (name: string, reason: string): ObjC.Object =>
  ObjC.classes.NSException.exceptionWithName_reason_userInfo_(nsString(name), nsString(reason), NULL);

// Of the objects of the tests, as the app calls the hooked methods too.
const hashCodes = new Set<string>();

// Runs `target selector:argument` in -[NSInvocationOperation main], which catches what it throws.
function operationOf(target: ObjC.Object, selector: string, argument: ObjC.Object): ObjC.Object {
  const init = ObjC.selector("initWithTarget:selector:object:");
  const allocated = ObjC.classes.NSInvocationOperation.alloc();
  const operation = new ObjC.Object(initInvocation(allocated.handle, init, target.handle, ObjC.selector(selector), argument.handle));
  for (const object of [target, operation, operation.invocation()]) hashCodes.add(addressHashCode(object.handle));
  return operation;
}

type Recorded = [method: string, exception: string | undefined];
// Sorted, as frooky notices a bit later that an exception has left a call.
const recorded = (events: ObjcHookEvent[]): Recorded[] =>
  events.map(({ method, exception }): Recorded => [method, exception]).sort(([a], [b]) => a.localeCompare(b));

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !condition(); i++) await sleepMilliseconds(5);
}

for (const mechanism of ["auto", "swizzle"] as ObjcHookMechanism[]) {
  describe(`an exception that leaves a hooked method, mechanism ${mechanism}`, () => {
    let events: ObjcHookEvent[];
    let manager: ObjcHookManager;
    let hooks: ObjcHook[];

    async function hook(...methods: [objcClass: string, method: string, params?: InputParam[]][]): Promise<void> {
      events = [];
      manager = new ObjcHookManager(
        stackTrace,
        {
          addEventToLog: (event: ObjcHookEvent) => {
            if (!hashCodes.has(event.hashCode!)) return;
            events.push(event);
            openCallGroupOfThread()?.push(event);
          },
        } as unknown as AgentContext,
        {
          mechanism,
        },
      );
      const declarations = methods.map(([objcClass, method, params]) => ({
        objcClass,
        method,
        ...(params && { params: normalizeInputParams(params) }),
        hookSettings: DEFAULT_HOOK_SETTINGS,
        decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
      }));
      const resolved = await manager.resolveHooks(declarations);
      hooks = resolved.flat() as ObjcHook[];
      expect(manager.registerHooks(hooks)).toBe(methods.length);
      // A new hook only takes effect once no thread runs a JavaScript callback.
      await sleepMilliseconds(100);
    }

    afterEach(() => manager.unregisterHooks(hooks));

    it("is in the event of each call that it leaves, and not in that of the call that catches it", async () => {
      await hook(["NSException", "-raise"], ["NSInvocation", "-invoke"], ["NSInvocationOperation", "-main"]);

      operationOf(newException("FrookyError", "why"), "raise", nsString("unused")).start();
      await until(() => events.length >= 3);

      expect(recorded(events)).toEqual([
        ["invoke", "FrookyError: why"],
        ["main", undefined],
        ["raise", "FrookyError: why"],
      ]);
    });

    it("leaves later calls as they are", async () => {
      await hook(["NSException", "-raise"], ["NSException", "-name"], ["NSInvocationOperation", "-main"]);

      for (const selector of ["raise", "name", "raise", "name"]) operationOf(newException("FrookyError", "why"), selector, nsString("x")).start();
      await until(() => events.length >= 8);

      expect(recorded(events)).toEqual([
        ...Array(4).fill(["main", undefined]),
        ...Array(2).fill(["name", undefined]),
        ...Array(2).fill(["raise", "FrookyError: why"]),
      ]);
    });

    it("takes the place of the return value and keeps the arguments", async () => {
      await hook(["NSObject", "-valueForKey:"]);

      operationOf(ObjC.classes.NSObject.new(), "valueForKey:", nsString("missing")).start();
      await until(() => events.length >= 1);

      const [event] = events;
      expect(event.argsIn).toEqual([{ type: "id", value: { type: "NSString", value: "missing" } }]);
      expect(event.returnValue).toBeUndefined();
      expect(event.exception).toMatch(/^NSUnknownKeyException: \[<NSObject 0x[0-9a-f]+> valueForUndefinedKey:\]/);
    });

    it("keeps the `out` parameters, as they were when it was thrown", async () => {
      await hook(["NSObject", "-valueForKey:", [["NSString *", "key", { direction: "out" }]]]);

      operationOf(ObjC.classes.NSObject.new(), "valueForKey:", nsString("missing")).start();
      await until(() => events.length >= 1);

      expect(events[0].argsOut).toEqual([{ type: "NSString *", name: "key", value: "missing" }]);
    });

    it("is in one event if several hook files record the call, with all of them", async () => {
      await hook(["NSException", "-raise"], ["NSException", "-raise"]);
      const groups: ObjcHookEvent[][] = [];
      const previous = onCallGroupClosed((group) => groups.push(group as ObjcHookEvent[]));

      operationOf(newException("FrookyError", "why"), "raise", nsString("unused")).start();
      await until(() => groups.length >= 1);
      onCallGroupClosed(previous);

      expect(groups.map(recorded)).toEqual([Array(2).fill(["raise", "FrookyError: why"])]);
    });

    it("is found on another thread, many times", async () => {
      await hook(["NSException", "-raise"], ["NSInvocationOperation", "-main"]);
      const queue = ObjC.classes.NSOperationQueue.new();

      for (let i = 0; i < 200; i++) queue.addOperation_(operationOf(newException("FrookyError", String(i)), "raise", nsString("x")));
      await until(() => events.length >= 400);

      const raised = new Set(events.filter(({ method }) => method === "raise").map(({ exception }) => exception));
      expect(raised).toEqual(new Set(Array.from({ length: 200 }, (_, i) => `FrookyError: ${i}`)));
      expect(recorded(events).filter(([method, exception]) => method === "main" && exception === undefined).length).toBe(200);
    });
  });
}

const throwBadAlloc = Module.getGlobalExportByName("_ZSt17__throw_bad_allocv");

// Calls std::istream::peek(), which catches what the buffer of its stream throws.
function catchBadAlloc(): void {
  const cin = Module.getGlobalExportByName("_ZNSt3__13cinE");
  const ios = cin.add(Number(cin.readPointer().sub(24).readS64()));
  const [state, buffer] = [ios.add(32), ios.add(40)];
  const functions = Memory.alloc(32 * 8);
  for (let i = 0; i < 32; i++) functions.add(i * 8).writePointer(throwBadAlloc);
  const throwingBuffer = Memory.alloc(128).writePointer(functions);
  const ownBuffer = buffer.readPointer();
  const peek = new NativeFunction(Module.getGlobalExportByName("_ZNSt3__113basic_istreamIcNS_11char_traitsIcEEE4peekEv"), "int", ["pointer"]);
  try {
    buffer.writePointer(throwingBuffer);
    peek(cin);
  } finally {
    buffer.writePointer(ownBuffer);
    state.writeU32(0);
  }
}

// Without a jailbreak, the functions of iOS can't be hooked.
const itWithInterceptor = Process.codeSigningPolicy === "required" ? it.skip : it;

describe("an exception that leaves a hooked C function", () => {
  async function eventsOf(address: NativePointer, start: () => void): Promise<NativeHookEvent[]> {
    const events: NativeHookEvent[] = [];
    const agent = { targetReady: Promise.resolve(), addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
    const manager = new NativeHookManager(stackTrace, agent, undefined, watchExceptions);
    const { name: module, base } = Process.getModuleByAddress(address);
    const declaration = {
      module,
      offset: address.strip().sub(base).toString(),
      params: normalizeInputParams([["void *", "first", { direction: "out" }]]),
      returns: normalizeInputReturn("pointer"),
      hookSettings: DEFAULT_HOOK_SETTINGS,
      decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
    };
    const [resolution] = await manager.resolveHooks([declaration]);
    const hooks = (await resolution) as NativeHook[];
    expect(manager.registerHooks(hooks)).toBe(1);
    try {
      await sleepMilliseconds(100);
      start();
      await until(() => events.length > 0);
    } finally {
      manager.unregisterHooks(hooks);
    }
    return events;
  }

  itWithInterceptor("is in its event, for an exception of Objective-C", async () => {
    const operation = operationOf(newException("FrookyError", "why"), "raise", nsString("unused"));
    const events = await eventsOf(Module.getGlobalExportByName("objc_exception_throw"), () => operation.start());

    expect(events.map(({ exception, argsOut, returnValue }) => [exception, argsOut?.length, returnValue])).toEqual([
      ["FrookyError: why", 1, undefined],
    ]);
  });

  itWithInterceptor("is in its event, for an exception of C++", async () => {
    const events = await eventsOf(throwBadAlloc, catchBadAlloc);

    expect(events.map(({ exception }) => exception)).toEqual(["std::bad_alloc: std::bad_alloc"]);
  });
});
