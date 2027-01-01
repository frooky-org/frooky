import ObjC from "frida-objc-bridge";
import type { Metadata } from "frida-swift-bridge/abi";
import { asSwiftObject, ClassMetadata, metadataFor, metadataOf } from "frida-swift-bridge/abi";
import {
  attachToMethod,
  attachToPlainFunction,
  attachWithImportedCFallback,
  attachWithoutDroppedCalls,
  fieldsOfSwiftClass,
  instanceFromJSNoJit,
  unwrapInterceptorValue,
  unwrapSwiftCharacter,
  weakValueAt,
} from "./swiftBridgeWorkarounds";
import type { SwiftMethodSignature } from "./swiftMethodDeclaration";
import { AnyValue } from "./decoders/helpers/swiftMemoryReaders";
import { addressOfInstance } from "./decoders/helpers/swiftValues";
import { seedFrozenSdkTypes } from "./swiftRuntimeTypes";
import Swift from "frida-swift-bridge";
import { cModuleUnavailableReason } from "../../shared/gum/cModule";
import { sleepMilliseconds } from "../../shared/utils";

function swiftMetadata(typeName: string): Metadata {
  const type = Swift.type(typeName);
  if (type === null) throw new Error(`no Swift type ${typeName}`);
  return metadataOf(type);
}

const optionalMetadata = (wrapped: string | Metadata): Metadata =>
  metadataFor("Swift.Optional", [typeof wrapped === "string" ? swiftMetadata(wrapped) : wrapped])!;

const canCompileCModule = cModuleUnavailableReason() === undefined;
const itWithCModule = canCompileCModule ? it : it.skip;

// A new hook only takes effect once no thread runs a JavaScript callback, so call until it fires.
async function untilHooked(call: () => void, fired: () => boolean): Promise<void> {
  while (!fired()) {
    call();
    await sleepMilliseconds(5);
  }
}

describe("swiftBridgeWorkarounds", () => {
  describe("unwrapInterceptorValue()", () => {
    it("unwraps POD Optional payloads and maps 'none' to null", () => {
      expect(unwrapInterceptorValue("none", "Swift.Optional<Swift.Int>")).toBeNull();
      expect(unwrapInterceptorValue({ some: int64(42) }, "Swift.Optional<Swift.Int>")).toEqual(int64(42));
      expect(unwrapInterceptorValue({ some: "frooky" }, "String?")).toBe("frooky");
      // Non-Optional enum cases named 'none' are preserved.
      expect(unwrapInterceptorValue("none", "MASTestApp.Mode")).toBe("none");
    });

    it("unwraps a non-POD Optional<Foundation.URL> SwiftValueObject", () => {
      seedFrozenSdkTypes();
      const instance = instanceFromJSNoJit(optionalMetadata("Foundation.URL"), null);
      try {
        expect(unwrapInterceptorValue(asSwiftObject(instance), "Swift.Optional<Foundation.URL>")).toBeNull();
      } finally {
        instance.dispose();
      }
    });
  });

  describe("attachToPlainFunction()", () => {
    // An iPhone without a jailbreak calls no listener of a function of iOS.
    itWithCModule("reads an Any and an Optional of it from the address in the register", () => {
      if (Process.arch !== "arm64") return;
      const target = Module.getGlobalExportByName("labs");
      const any = Memory.alloc(32);
      any.writeS64(-7).add(24).writePointer(swiftMetadata("Swift.Int").handle);
      for (const type of ["Any", "Swift.Optional<Any>"]) {
        const signature = { argTypeNames: [type], retTypeName: "()", isAsync: false, throws: false } as unknown as SwiftMethodSignature;
        const seen: unknown[] = [];
        const listener = attachToPlainFunction(target, signature, { onEnter: ([value]) => void seen.push(value) });
        try {
          Interceptor.flush();
          new NativeFunction(target, "pointer", ["pointer"])(any);
        } finally {
          listener?.detach();
        }
        expect([type, ...seen]).toEqual([type, new AnyValue("Swift.Int", int64(-7))]);
      }
    });

    it("reads a typed pointer as its address, and one that is nil as null", async () => {
      const argTypeNames = ["Swift.Int32", "Swift.UnsafePointer<Swift.Int8>", "Swift.Optional<Swift.UnsafeMutablePointer<Swift.Int>>"];
      const signature = { argTypeNames, retTypeName: "Swift.Int32" } as SwiftMethodSignature;
      const calls: unknown[][] = [];
      const address = Module.getGlobalExportByName("receive_request");
      const listener = attachToPlainFunction(address, signature, { onEnter: (args) => calls.push(args) })!;
      try {
        const receive = new NativeFunction(address, "int", ["int", "pointer", "pointer"]);
        await untilHooked(
          () => receive(1, ptr("0x1234"), NULL),
          () => calls.length > 0,
        );
      } finally {
        listener.detach();
      }

      expect(calls[0]).toEqual([1, ptr("0x1234"), null]);
    });
  });

  describe("attachWithImportedCFallback()", () => {
    // Methods of MastgAbiCatalog that return the registers of their argument, and the registers of the value 3 and of `nil`.
    const optionals: [bits: number, method: string, type: string, three: UInt64[], nil: UInt64[]][] = [
      [64, "15passOptionalIntySiSgAEFZ", "__C.NSURLRequestCachePolicy", [uint64(3), uint64(0)], [uint64(0), uint64(1)]],
      [32, "17passOptionalInt32ys0H0VSgAGFZ", "__C.CLAuthorizationStatus", [uint64(3)], [uint64("0x100000000")]],
    ];
    for (const [bits, method, type, three, nil] of optionals) {
      it(`reads an Optional of a ${bits}-bit enum of C and the argument after it, and an Optional that is returned`, async () => {
        const address = Module.getGlobalExportByName(`$s10MASTestApp15MastgAbiCatalogO${method}`);
        const optional = `Swift.Optional<${type}>`;
        const signature = { argTypeNames: [optional, "Swift.Int"], retTypeName: optional } as SwiftMethodSignature;
        const calls: unknown[] = [];
        const listener = attachWithImportedCFallback(address, signature, {
          onEnter: (args) => void calls.push(...args),
          onLeave: (returned) => void calls.push(returned),
        });
        const words = three.map(() => "uint64");
        const pass = new NativeFunction(address, words as any, [...words, "int64"] as any) as unknown as (...args: (UInt64 | number)[]) => void;
        try {
          await untilHooked(
            () => pass(...three, 7),
            () => calls.length > 0,
          );
          pass(...nil, 7);
        } finally {
          listener.detach();
        }

        expect(calls.map((value) => value && Number(value))).toEqual([3, 7, 3, null, 7, null]);
      });
    }
  });

  describe("attachToMethod()", () => {
    it("lets the bridge hook an address as the method of a symbol, also a private one and one with another alphabet", async () => {
      const address = Module.getGlobalExportByName("receive_request");
      const receive = new NativeFunction(address, "int", ["int", "pointer", "pointer"]);
      const file = "33_0123456789ABCDEF0123456789ABCDEFLL";
      // MyApp.Api.check(Swift.Int) -> Swift.Int, and the last one with the name `größe`.
      const symbols = ["5check", `5check${file}`, `009gre_GkaIi${file}`].map((name) => `$s5MyApp3ApiC${name}yS2iF`);
      for (const [i, symbol] of symbols.entries()) {
        const calls: unknown[][] = [];
        const listener = attachToMethod(address, symbol, () => Swift.Interceptor.attach(address, { onEnter: (args) => void calls.push(args) }));
        try {
          await untilHooked(
            () => receive(i, NULL, NULL),
            () => calls.length > 0,
          );
        } finally {
          listener.detach();
        }
        expect([symbol, ...calls[0]]).toEqual([symbol, int64(i)]);
      }
    });
  });

  describe("attachWithoutDroppedCalls()", () => {
    const atoi = new NativeFunction(Module.getGlobalExportByName("atoi"), "int", ["pointer"]);
    const text = Memory.allocUtf8String("42");

    itWithCModule("doesn't pass a dropped call on to the listener that is attached inside it", async () => {
      const calls: string[] = [];
      let drops = false;
      const interceptor = Interceptor;
      const listener = attachWithoutDroppedCalls(
        () => drops,
        () =>
          Interceptor.attach(atoi, {
            onEnter: () => void calls.push("enter"),
            onLeave: () => void calls.push("leave"),
          }),
      );
      try {
        expect(Interceptor).toBe(interceptor);
        await untilHooked(
          () => atoi(text),
          () => calls.length > 0,
        );
        calls.length = 0;
        drops = true;
        atoi(text);
        expect(calls).toEqual([]);
        drops = false;
        atoi(text);
        expect(calls).toEqual(["enter", "leave"]);
      } finally {
        listener.detach();
      }
    });

    it("restores the Interceptor if the attach fails", () => {
      const interceptor = Interceptor;
      const fail = () => {
        throw new Error("no signature");
      };
      expect(() => attachWithoutDroppedCalls(() => false, fail)).toThrow("no signature");
      expect(Interceptor).toBe(interceptor);
    });
  });

  describe("fieldsOfSwiftClass()", () => {
    it("gives offsets after the superclass, also if it has grown since the class was built", () => {
      // On a device, UIResponder is larger than in the SDK that SwiftUI was built with.
      const { handle, $superClass } = ObjC.classes["SwiftUI.AppSceneDelegate"];
      const offsets = fieldsOfSwiftClass(new ClassMetadata(handle)).map(({ offset }) => offset);
      expect(Math.min(...offsets)).toBeGreaterThanOrEqual(ObjC.api.class_getInstanceSize($superClass!.handle).toInt32());
    });
  });

  describe("weakValueAt()", () => {
    it("gives the object of a weak reference, and nothing once the object is gone", () => {
      const BOX = "MASTestApp.MastgBox";
      const swiftFunction = (name: string, args: NativeFunctionArgumentType[]) =>
        new NativeFunction(Module.getGlobalExportByName(name), "pointer", args) as (...args: NativePointer[]) => NativePointer;
      const { handle: object }: ObjC.Object = ObjC.classes[BOX].alloc();
      const reference = Memory.alloc(2 * Process.pointerSize);
      swiftFunction("swift_unknownObjectWeakInit", ["pointer", "pointer"])(reference, object);
      const read = () => unwrapInterceptorValue(weakValueAt(optionalMetadata(BOX), reference), `Swift.Optional<${BOX}>`);

      expect([read(), read()].map((value) => String(addressOfInstance(value)))).toEqual([String(object), String(object)]);
      swiftFunction("swift_release", ["pointer"])(object);

      expect(read()).toBeNull();
    });
  });

  describe("unwrapSwiftCharacter()", () => {
    it("unwraps _str field snapshots, SwiftValueObject facades, and direct strings", () => {
      const charInstance = instanceFromJSNoJit(swiftMetadata("Swift.Character"), { _str: "é" });
      try {
        expect(unwrapSwiftCharacter({ _str: "A" })).toBe("A");
        expect(unwrapSwiftCharacter(asSwiftObject(charInstance))).toBe("é");
        expect(unwrapSwiftCharacter("Z")).toBe("Z");
        expect(unwrapSwiftCharacter({ other: "A" })).toBeUndefined();
      } finally {
        charInstance.dispose();
      }
    });
  });
});
