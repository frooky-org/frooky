import type { InputSettings } from "../../src/shared/input/inputSettings";
import type { BenchmarkCase, LoadCase, PrepareCalls, RunOnThread, StressCase } from "./harness";
import { endToEndCases, runOnNewThread } from "./harness";

// lfind() is a native loop that every platform has, also where a CModule can't be compiled. It calls the comparison
// function once per element until this returns 0, here never, as the target returns its first argument.
const lfind = new NativeFunction(Module.getGlobalExportByName("lfind"), "pointer", ["pointer", "pointer", "pointer", "size_t", "pointer"]);
const OTHER_MODULE = Process.getModuleByAddress(Module.getGlobalExportByName(Process.platform === "darwin" ? "objc_msgSend" : "dlopen")).name;

const SHORT_TEXT = Memory.allocUtf8String("frooky-secret-42");
const LONG_TEXT = Memory.allocUtf8String("x".repeat(1000));

export const NOT_MATCHING = { callerFilter: { equals: OTHER_MODULE } };

export function callThroughLfind(target: NativePointer, firstArgument = SHORT_TEXT): PrepareCalls {
  return (count) => {
    const elements = Memory.alloc(8).writeU64(count);
    return { call: () => lfind(firstArgument, SHORT_TEXT, elements, 1, target) };
  };
}

const INT = { params: [["int", "value"]] };
const TEXT = { params: [["const char *", "text"]] };

const hookOn =
  (module: Module, target: NativePointer) =>
  (settings: InputSettings, declaration: object): Pick<LoadCase, "config" | "prepareCalls"> => ({
    prepareCalls: callThroughLfind(target),
    config: {
      hookCollections: [{ module: module.name, hooks: [{ offset: target.sub(module.base).toUInt32(), settings, ...declaration }] }],
    },
  });

export function nativeCases(module: Module, target: NativePointer): BenchmarkCase[] {
  const hook = hookOn(module, target);
  const cases: Omit<BenchmarkCase, "runOnThread">[] = [
    { name: "hook with a string of 16 bytes", calls: "recorded", timesDecoding: true, ...hook({}, TEXT) },
    { name: "argFilter drops", calls: "dropped", ...hook({}, { params: [["int", "value", { argFilter: { equals: 1 } }]] }) },
    { name: "callerFilter drops", calls: "dropped", ...hook(NOT_MATCHING, INT) },
  ];
  return cases.map((benchmarkCase) => ({ ...benchmarkCase, name: `native: ${benchmarkCase.name}`, runOnThread: runOnNewThread }));
}

export function nativeLoadCases(module: Module, target: NativePointer): LoadCase[] {
  const hook = hookOn(module, target);
  return [
    { name: "native: hook with an int", ...hook({}, INT) },
    { name: "native: hook with a string of 1000 bytes", ...hook({}, TEXT), prepareCalls: callThroughLfind(target, LONG_TEXT) },
  ];
}

export function nativeStressCase(module: Module, target: NativePointer): StressCase {
  return { name: "native: hook with an int, nativeStackTrace", eventsPerCall: 1, ...hookOn(module, target)({ nativeStackTrace: true }, INT) };
}

function ipv4Address(): NativePointer {
  const [AF_INET, SIZE] = [2, 16];
  const struct = Memory.alloc(SIZE);
  if (Process.platform === "darwin") struct.writeU8(SIZE).add(1).writeU8(AF_INET);
  else struct.writeU16(AF_INET);
  struct.add(2).writeByteArray([0x01, 0xbb, 10, 0, 2, 16]);
  return struct;
}

const NUMBER = 42;
const BUFFER_SIZE = 16;

export type RequestTarget = {
  // Takes a number, a `struct sockaddr *` and a buffer, and returns a number.
  address: NativePointer;
  // The module with the loop in native code that calls it.
  caller: string;
  prepareCalls: (number: number, address: NativePointer, buffer: NativePointer) => PrepareCalls;
  runOnThread: RunOnThread;
  hasJavaStack: boolean;
};

export function nativeEndToEndCases({ address, caller, prepareCalls, runOnThread, hasJavaStack }: RequestTarget): BenchmarkCase[] {
  const module = Process.getModuleByAddress(address);
  const offset = address.sub(module.base).toUInt32();
  const number = (settings: object = {}) => ["int", "number", settings];
  const socketAddress = ["const struct sockaddr *", "address"];
  const buffer = ["void *", "buffer", { direction: "inout", decoder: "hex", slice: { length: BUFFER_SIZE } }];
  // Every call matches.
  const argFilter = { min: 0 };
  return endToEndCases(
    "native",
    {
      prepareCalls: prepareCalls(NUMBER, ipv4Address(), Memory.alloc(BUFFER_SIZE)),
      runOnThread,
      attach() {
        const listener = Interceptor.attach(address, { onEnter() {}, onLeave() {} });
        return () => listener.detach();
      },
    },
    (settings, declaration) => ({ hookCollections: [{ module: module.name, hooks: [{ offset, settings, ...declaration }] }] }),
    [
      { name: "simple hook", decodes: { params: [], returns: false } },
      { name: "simple decoder", declaration: { params: [number()] }, decodes: { params: [0], returns: false } },
      { name: "complex decoder", declaration: { params: [number(), socketAddress] }, decodes: { params: [0, 1], returns: false } },
      { name: "return value", declaration: { returns: "int" }, decodes: { params: [0, 1], returns: true } },
      { name: "inout", declaration: { params: [number(), socketAddress, buffer] }, decodes: { params: [0, 1, 2], returns: true } },
      { name: "nativeStackTrace", settings: { nativeStackTrace: true } },
      ...(hasJavaStack ? [{ name: "javaStackTrace", settings: { javaStackTrace: true } }] : []),
      { name: "argFilter", declaration: { params: [number({ argFilter }), socketAddress, buffer] } },
      { name: "callerFilter", settings: { callerFilter: { equals: caller } } },
      { name: "set", declaration: { params: [number({ argFilter, set: NUMBER + 1 }), socketAddress, buffer] } },
    ],
  );
}
