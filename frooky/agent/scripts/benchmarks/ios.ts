import ObjC from "frida-objc-bridge";
import Swift from "frida-swift-bridge";
import { metadataFor } from "frida-swift-bridge/abi";
import { iosPlatform } from "../../src/ios/platform";
import { instanceFromJSNoJit } from "../../src/ios/swift/swiftBridgeWorkarounds";
import type { InputSettings } from "../../src/shared/input/inputSettings";
import { memoryOfIosApp } from "../stability/memoryOfIosApp";
import type { BenchmarkCase, PrepareCalls, StressCase } from "./harness";
import { createBenchmarkExports, endToEndCases, onReloadsAndNewThreads, runOnNewThread } from "./harness";
import { callThroughLfind, nativeCases, nativeEndToEndCases, nativeLoadCases, nativeStressCase, NOT_MATCHING } from "./nativeCases";

// Returns its argument, in the iOS target app (tests/target-apps/ios/value-passing).
const PASS_INT = "$s10MASTestApp15MastgAbiCatalogO7passIntyS2iFZ";

// Works for 1 us, as the Swift method of the same cases does.
const RECEIVE_REQUEST = "receive_request";

function appFunction(symbolName: string): [Module, NativePointer] {
  for (const module of Process.enumerateModules().filter(({ name }) => name.startsWith("MASTestApp"))) {
    const symbol = module.enumerateSymbols().find(({ name, address }) => name === symbolName && !address.isNull());
    if (symbol) return [module, symbol.address];
  }
  throw new Error(`${symbolName} isn't in the app: build and install the target app value-passing`);
}

const OBJC_CALLING_MODULE = "CoreFoundation";
const msgSend = Module.getGlobalExportByName("objc_msgSend");
const performOnAll = new NativeFunction(msgSend, "void", ["pointer", "pointer", "pointer", "pointer"]);
const arrayWithObjects = new NativeFunction(msgSend, "pointer", ["pointer", "pointer", "pointer", "size_t"]);
const poolPush = new NativeFunction(Module.getGlobalExportByName("objc_autoreleasePoolPush"), "pointer", []);
const poolPop = new NativeFunction(Module.getGlobalExportByName("objc_autoreleasePoolPop"), "void", ["pointer"]);

const performSelector = (selector: string, argument: NativePointer): PrepareCalls =>
  callOnCopies(ObjC.classes.MastgObjcTest.new(), selector, argument);

// -[NSArray makeObjectsPerformSelector:withObject:] calls the method once per element.
function callOnCopies(receiver: ObjC.Object, selector: string, argument = NULL): PrepareCalls {
  return (count) => {
    const elements = Memory.alloc(Math.max(1, count) * Process.pointerSize);
    for (let i = 0; i < count; i++) elements.add(i * Process.pointerSize).writePointer(receiver.handle);
    const array = new ObjC.Object(arrayWithObjects(ObjC.classes.NSArray.handle, ObjC.selector("arrayWithObjects:count:"), elements, count)).retain();
    const [perform, performed] = [ObjC.selector("makeObjectsPerformSelector:withObject:"), ObjC.selector(selector)];
    return {
      call() {
        const pool = poolPush();
        performOnAll(array.handle, perform, performed, argument);
        poolPop(pool);
      },
      dispose: () => array.release(),
    };
  };
}

const nsString = (text: string): ObjC.Object => ObjC.classes.NSString.stringWithString_(text);

const receiveInt = () => performSelector("receiveInt:", NULL);

const hookReceiveInt = (settings: InputSettings = {}, declaration: object = {}) => ({
  config: { hookCollections: [{ objcClass: "MastgObjcTest", hooks: [{ method: "-receiveInt:", settings, ...declaration }] }] },
});

function objcCases(): BenchmarkCase[] {
  const prepareCalls = receiveInt();
  const cases: Omit<BenchmarkCase, "runOnThread">[] = [
    {
      name: "hook with an NSString",
      calls: "recorded",
      timesDecoding: true,
      prepareCalls: performSelector("receiveString:", nsString("frooky-secret-42").retain().handle),
      config: { hookCollections: [{ objcClass: "MastgObjcTest", hooks: ["-receiveString:"] }] },
    },
    {
      name: "argFilter drops",
      calls: "dropped",
      prepareCalls,
      ...hookReceiveInt({}, { params: [["NSInteger", "value", { argFilter: { equals: 1 } }]] }),
    },
    { name: "callerFilter drops", calls: "dropped", prepareCalls, ...hookReceiveInt({ callerFilter: { equals: "libobjc.A.dylib" } }) },
    {
      name: "inherited method of another class drops",
      calls: "dropped",
      prepareCalls,
      config: { hookCollections: [{ objcClass: "MastgObjcChild", hooks: ["-receiveInt:"] }] },
    },
  ];
  return cases.map((benchmarkCase) => ({ ...benchmarkCase, name: `objc: ${benchmarkCase.name}`, runOnThread: runOnNewThread }));
}

// Of a function of the app that takes and returns a Swift value of one or two words.
function swiftFunction(module: Module, type: string, method: string): NativePointer {
  const symbols = module.enumerateSymbols().filter(({ name, address }) => name.includes(type) && !address.isNull());
  const symbol = symbols.find(({ name }) => Swift.demangle(name)?.startsWith(`static MASTestApp.${type}.${method}(`));
  if (!symbol) throw new Error(`no symbol of ${type}.${method}`);
  return symbol.address;
}

// CFArrayApplyFunction() calls a function with an element and a pointer of its caller, here the two words of a Swift String.
function callWithString(target: NativePointer, text: string): PrepareCalls {
  const coreFoundation = (name: string, returnType: NativeFunctionReturnType, ...args: NativeFunctionArgumentType[]) =>
    new NativeFunction(Module.getGlobalExportByName(name), returnType, args as any);
  const createArray = coreFoundation("CFArrayCreate", "pointer", "pointer", "pointer", "long", "pointer");
  const applyFunction = coreFoundation("CFArrayApplyFunction", "void", "pointer", ["long", "long"] as any, "pointer", "pointer");
  // It releases the text when it is collected.
  const string = instanceFromJSNoJit(metadataFor("Swift.String")!, text);
  return (count) => {
    const [first, second] = [0, 8].map((offset) => string.handle.add(offset).readPointer());
    const values = Memory.alloc(Math.max(1, count) * Process.pointerSize);
    for (let i = 0; i < count; i++) values.add(i * Process.pointerSize).writePointer(first);
    const array = (createArray as any)(NULL, values, count, NULL) as NativePointer;
    return { call: () => (applyFunction as any)(array, [0, count], target, second) };
  };
}

const PASSED_INT = ptr(42);

const hookPassInt = (target: NativePointer, settings: InputSettings = {}, declaration: object = {}) => ({
  prepareCalls: callThroughLfind(target, PASSED_INT),
  config: { hookCollections: [{ swiftType: "MASTestApp.MastgAbiCatalog", hooks: [{ method: "passInt(_:)", settings, ...declaration }] }] },
});

function swiftCases(module: Module, passInt: NativePointer): BenchmarkCase[] {
  const cases: Omit<BenchmarkCase, "runOnThread">[] = [
    {
      name: "hook with a String",
      calls: "recorded",
      timesDecoding: true,
      prepareCalls: callWithString(swiftFunction(module, "MastgAbiCatalog", "passString"), "frooky-secret-42"),
      config: { hookCollections: [{ swiftType: "MASTestApp.MastgAbiCatalog", hooks: [{ method: "passString" }] }] },
    },
    { name: "argFilter drops", calls: "dropped", ...hookPassInt(passInt, {}, { params: [["Int", "value", { argFilter: { equals: 1 } }]] }) },
    { name: "callerFilter drops", calls: "dropped", ...hookPassInt(passInt, NOT_MATCHING) },
    {
      name: "inherited method of another class drops",
      calls: "dropped",
      prepareCalls: receiveInt(),
      config: { hookCollections: [{ swiftType: "MASTestApp.MastgObjcChild", hooks: ["receiveInt"] }] },
    },
  ];
  return cases.map((benchmarkCase) => ({ ...benchmarkCase, name: `swift: ${benchmarkCase.name}`, runOnThread: runOnNewThread }));
}

// CFDictionaryApplyFunction() calls a function with a key, a value and a pointer of its caller.
const DICTIONARY_SIZE = 1000;

function callThroughCFDictionary(target: NativePointer, value: NativePointer, context: NativePointer): PrepareCalls {
  const coreFoundation = (name: string, returnType: NativeFunctionReturnType, count: number) =>
    new NativeFunction(Module.getGlobalExportByName(name), returnType, Array(count).fill("pointer")) as NativeFunction<any, NativePointer[]>;
  const createDictionary = coreFoundation("CFDictionaryCreateMutable", "pointer", 4);
  const addValue = coreFoundation("CFDictionaryAddValue", "void", 3);
  const applyFunction = coreFoundation("CFDictionaryApplyFunction", "void", 3);
  const dictionaries = new Map<number, NativePointer>();
  const dictionaryOf = (size: number): NativePointer => {
    const dictionary = createDictionary(NULL, NULL, NULL, NULL);
    // 0 isn't a valid key.
    for (let key = 1; key <= size; key++) addValue(dictionary, ptr(key), value);
    dictionaries.set(size, dictionary);
    return dictionary;
  };
  return (count) => {
    const sizes = [...Array<number>(Math.floor(count / DICTIONARY_SIZE)).fill(DICTIONARY_SIZE), count % DICTIONARY_SIZE];
    const applied = sizes.map((size) => dictionaries.get(size) ?? dictionaryOf(size));
    return {
      call() {
        for (const dictionary of applied) applyFunction(dictionary, target, context);
      },
    };
  };
}

const urlRequest = () => {
  const { NSURL, NSURLRequest } = ObjC.classes;
  return NSURLRequest.requestWithURL_(NSURL.URLWithString_(nsString("https://mas.owasp.org"))).retain();
};

const REQUEST_SELECTOR = "receive:request:buffer:";
// The invocation doesn't keep it alive.
const REQUEST_BUFFER = Memory.alloc(16);

// -[NSInvocation invoke] calls the method with the same arguments each time.
function invocationOf(target: ObjC.Object, selector: string, values: NativePointer[]): ObjC.Object {
  const invocation = ObjC.classes.NSInvocation.invocationWithMethodSignature_(target.methodSignatureForSelector_(ObjC.selector(selector))).retain();
  invocation.setTarget_(target);
  invocation.setSelector_(ObjC.selector(selector));
  values.forEach((value, i) => invocation.setArgument_atIndex_(Memory.alloc(Process.pointerSize).writePointer(value), i + 2));
  return invocation;
}

function objcEndToEndCases(receiveRequest: NativePointer): BenchmarkCase[] {
  const addMethod = new NativeFunction(Module.getGlobalExportByName("class_addMethod"), "bool", ["pointer", "pointer", "pointer", "pointer"]);
  addMethod(ObjC.classes.MastgObjcTest.handle, ObjC.selector(REQUEST_SELECTOR), receiveRequest, Memory.allocUtf8String("i@:i@^v"));
  const method = ObjC.classes.MastgObjcTest[`- ${REQUEST_SELECTOR}`] as ObjC.ObjectMethod;
  const number = (settings: object = {}) => ["int", "number", settings];
  const others = [
    ["NSURLRequest *", "request"],
    ["void *", "buffer", { direction: "inout", decoder: "hex", slice: { length: 16 } }],
  ];
  // Every call matches.
  const argFilter = { min: 0 };
  return endToEndCases(
    "objc",
    {
      prepareCalls: callOnCopies(
        invocationOf(ObjC.classes.MastgObjcTest.new(), REQUEST_SELECTOR, [ptr(42), urlRequest().handle, REQUEST_BUFFER]),
        "invoke",
      ),
      runOnThread: runOnNewThread,
      attach() {
        // Without a jailbreak, only the method can be replaced.
        if (Process.codeSigningPolicy === "required") {
          const original = method.implementation as unknown as NativePointer & ((...args: unknown[]) => unknown);
          method.implementation = ObjC.implement(method, (...args: unknown[]) => original(...args));
          return () => (method.implementation = original);
        }
        const listener = Interceptor.attach(method.implementation, { onEnter() {}, onLeave() {} });
        return () => listener.detach();
      },
    },
    (settings, declaration) => ({
      hookCollections: [{ objcClass: "MastgObjcTest", hooks: [{ method: `-${REQUEST_SELECTOR}`, settings, ...declaration }] }],
    }),
    [
      { name: "simple hook", decodes: { params: [], returns: false } },
      { name: "simple decoder", decodes: { params: [0], returns: false } },
      { name: "complex decoder", decodes: { params: [0, 1], returns: false } },
      { name: "return value", decodes: { params: [0, 1], returns: true } },
      { name: "inout", declaration: { params: [number(), ...others] }, decodes: { params: [0, 1, 2], returns: true } },
      { name: "nativeStackTrace", settings: { nativeStackTrace: true } },
      { name: "argFilter", declaration: { params: [number({ argFilter }), ...others] } },
      { name: "callerFilter", settings: { callerFilter: { equals: OBJC_CALLING_MODULE } } },
      { name: "set", declaration: { params: [number({ argFilter, set: 43 }), ...others] } },
    ],
  );
}

function swiftEndToEndCases(module: Module): BenchmarkCase[] {
  const target = swiftFunction(module, "MastgBenchmark", "receive");
  return endToEndCases(
    "swift",
    {
      // It returns 1, so lfind() doesn't stop.
      prepareCalls: callThroughLfind(swiftFunction(module, "MastgBenchmark", "callReceive")),
      runOnThread: runOnNewThread,
      attach() {
        const listener = Interceptor.attach(target, { onEnter() {}, onLeave() {} });
        return () => listener.detach();
      },
    },
    (settings, declaration) => ({
      hookCollections: [{ swiftType: "MASTestApp.MastgBenchmark", hooks: [{ method: "receive", settings, ...declaration }] }],
    }),
    [
      { name: "simple hook", decodes: { params: [], returns: false } },
      { name: "simple decoder", decodes: { params: [0, 2], returns: false } },
      { name: "text decoder", decodes: { params: [0, 1, 2], returns: false } },
      { name: "return value", decodes: { params: [0, 1, 2], returns: true } },
      { name: "nativeStackTrace", settings: { nativeStackTrace: true } },
      { name: "argFilter", declaration: { params: [["Bool", "a", { argFilter: { equals: true } }], "String", "Double"] } },
      { name: "callerFilter", settings: { callerFilter: { equals: module.name } } },
    ],
  );
}

const stressCases = (module: Module, passInt: NativePointer): StressCase[] => [
  ...[
    nativeStressCase(module, passInt),
    { name: "objc: hook with an int", prepareCalls: receiveInt(), eventsPerCall: 1, ...hookReceiveInt() },
    { name: "swift: hook with an Int", eventsPerCall: 1, ...hookPassInt(passInt) },
  ].flatMap(onReloadsAndNewThreads),
  {
    name: "objc: argFilter keeps the calls of the test, nativeStackTrace",
    prepareCalls: performSelector("receiveInt:", ptr(4321)),
    eventsPerCall: 1,
    config: {
      settings: { nativeStackTrace: true },
      hookCollections: [
        {
          objcClass: "MastgObjcTest",
          hooks: [
            { method: "-receiveInt:", params: [["NSInteger", "value", { argFilter: { equals: 4321 } }]] },
            { method: "-receiveInt:", params: [["NSInteger", "value", { argFilter: { equals: 1 } }]] },
          ],
        },
      ],
    },
  },
  {
    name: "objc and swift: patterns for NSURL, the app's test class and Swift type",
    prepareCalls: receiveInt(),
    eventsPerCall: 1,
    ownEvent: /receiveInt:/,
    hooksMayWait: true,
    config: {
      hookCollections: [
        { objcClass: "NSURL", hooks: ["-*"] },
        { objcClass: "MastgObjcTest", hooks: ["-*"] },
        { swiftType: "MASTestApp.MastgAbiCatalog", hooks: ["pass*"] },
      ],
    },
  },
];

rpc.exports = createBenchmarkExports(iosPlatform, memoryOfIosApp, {
  calls() {
    const [module, passInt] = appFunction(PASS_INT);
    const [, receiveRequest] = appFunction(RECEIVE_REQUEST);
    return [
      ...nativeCases(module, passInt),
      ...nativeEndToEndCases({
        address: receiveRequest,
        caller: OBJC_CALLING_MODULE,
        prepareCalls: (_, socketAddress, buffer) => callThroughCFDictionary(receiveRequest, socketAddress, buffer),
        runOnThread: runOnNewThread,
        hasJavaStack: false,
      }),
      ...objcCases(),
      ...objcEndToEndCases(receiveRequest),
      ...swiftCases(module, passInt),
      ...swiftEndToEndCases(module),
    ];
  },
  loads: () => nativeLoadCases(...appFunction(PASS_INT)),
  stress: () => stressCases(...appFunction(PASS_INT)),
});
