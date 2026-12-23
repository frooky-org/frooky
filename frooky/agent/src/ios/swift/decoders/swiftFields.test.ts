import ObjC from "frida-objc-bridge";
import Swift from "frida-swift-bridge";
import { metadataOf } from "frida-swift-bridge/abi";
import { DEFAULT_BASE_DECODER_SETTINGS } from "../../../shared/defaultValues";
import type { DecoderChoice } from "../../../shared/frookySettings";
import type { InputParamSettings } from "../../../shared/inputParsing/inputSettings";
import { normalizeValueSettings } from "../../../shared/inputParsing/inputSettings";
import type { InputTypes } from "../../../shared/inputParsing/inputTypes";
import { readTypes } from "../../../shared/inputParsing/inputTypes";
import { addressHashCode } from "../../../shared/utils";
import { objcDecoderResolver } from "../../objc/decoders/objcDecoderResolver";
import { objcObjects, typeOfObject } from "../../objc/decoders/objcObjects";
import { findTypeMethods } from "../swiftMethodSymbols";
import { SwiftDecoderResolver } from "./swiftDecoderResolver";
import { swiftFieldsOf } from "./swiftFields";
import { valueAt } from "./swiftMemoryReaders";

type TestSettings = InputParamSettings<DecoderChoice> & { types?: InputTypes };

// As an Objective-C hook shows an object that it gets as `id`.
function decode(object: NativePointer, { types, ...settings }: TestSettings = {}): unknown {
  const { definitions, settings: settingsByType } = readTypes(types);
  return objcDecoderResolver(swiftFieldsOf)
    .resolveDecoder({
      ...{ type: "id", types: definitions, settingsByType },
      settings: normalizeValueSettings(settings, DEFAULT_BASE_DECODER_SETTINGS),
    })
    .decode(object).value;
}

const SESSION = "MASTestApp.MastgSession";
const BOX = "MASTestApp.MastgBox";

describe("swiftFieldsOf()", () => {
  const decodable = { type: "id", settings: DEFAULT_BASE_DECODER_SETTINGS };
  // A subclass of NSObject.
  const newSession = (): ObjC.Object => ObjC.classes[SESSION].alloc().init();
  // A class without one of Objective-C, from a function of the app: the bridge would call its initializer with new machine code,
  // which iOS forbids without a jailbreak.
  function newBox(): NativePointer {
    const { address } = Process.enumerateModules()
      .filter((module) => module.name.startsWith("MASTestApp"))
      .flatMap((module) => findTypeMethods(module, "MASTestApp.MastgTest"))
      .find(({ name }) => name.startsWith("MASTestApp.MastgTest.box("))!;
    return new NativeFunction(address, "pointer", [])();
  }

  it("shows the fields of a Swift class", () => {
    expect(decode(newSession().handle)).toEqual({ type: SESSION, value: { logins: "0" } });
    expect(decode(newBox())).toEqual({ type: BOX, value: { value: "7" } });
  });

  it("shows the fields of a Swift object in a collection", () => {
    const session = { type: SESSION, value: { logins: "0" } };
    expect(decode(ObjC.classes.NSArray.arrayWithObject_(newSession()).handle)).toEqual({ type: "NSArray", value: [session] });
  });

  it("decodes a field with the settings of its Swift type or of its class", () => {
    const session = newSession().handle;
    expect(decode(session, { types: { "Swift.Int": { decoder: "hex" } } })).toEqual({ type: SESSION, value: { logins: "0x0" } });
    const byHash = decode(session, { types: { MastgSession: { decoder: "hashCode" } } });
    expect(byHash).toEqual({ type: SESSION, value: SESSION, hashCode: addressHashCode(session) });
  });

  it("shows only the named fields", () => {
    expect(decode(newBox(), { decoder: { fields: ["value"] } })).toEqual({ value: "7" });
  });

  it("shows an object in a field as anywhere else in the hook", () => {
    // The scene delegate of SwiftUI is a Swift class, whose `window` UIKit asks for.
    const delegate = ObjC.classes.UIApplication.sharedApplication().connectedScenes().anyObject().delegate();
    const window = swiftFieldsOf(delegate.$class.handle, decodable).find(({ name }) => name === "window")!;
    expect(window.type).toBe("id");
    expect(String(window.read(delegate.handle))).toBe(String(delegate.window().handle));
  });

  it("shows an empty field as null", () => {
    // The app has no delegate of its own.
    const delegate = ObjC.classes.UIApplication.sharedApplication().delegate();
    expect(decode(delegate.handle, { decoder: { fields: ["fallbackDelegate"] } })).toEqual({ fallbackDelegate: null });
  });

  it("has no fields for a class of Objective-C", () => {
    expect(swiftFieldsOf(ObjC.classes.NSObject.handle, decodable)).toEqual([]);
  });

  it("prefers the text of a Swift class that describes itself", () => {
    // It is a `CustomDebugStringConvertible`.
    const createInstance = new NativeFunction(Module.getGlobalExportByName("class_createInstance"), "pointer", ["pointer", "size_t"]);
    const keyPath = createInstance(ObjC.classes._TtCs10AnyKeyPath.handle, 0);
    expect([keyPath, newBox()].map((object) => objcObjects.contentOf(typeOfObject(object)).shows)).toEqual([["text", "fields"], "fields"]);
  });

  describe("swiftReader()", () => {
    // As a Swift hook shows a value of the declared type.
    const decodeInSwift = (type: string, value: unknown, settings: InputParamSettings<DecoderChoice> = {}): unknown =>
      SwiftDecoderResolver.resolveDecoder({ type, settings: normalizeValueSettings(settings, DEFAULT_BASE_DECODER_SETTINGS) }).decode(value).value;
    const sceneDelegate = (): ObjC.Object => ObjC.classes.UIApplication.sharedApplication().connectedScenes().anyObject().delegate();

    it("shows a Swift object as in an Objective-C hook, also one that Objective-C code passes on", () => {
      const session = newSession();
      expect(decodeInSwift(SESSION, session.handle)).toEqual({ logins: "0" });
      expect(decodeInSwift("__C.NSObject", session.handle)).toEqual({ type: SESSION, value: { logins: "0" } });
      expect(decodeInSwift("__C.NSArray", ObjC.classes.NSArray.arrayWithObject_(session).handle)).toEqual({
        type: "NSArray",
        value: [{ type: SESSION, value: { logins: "0" } }],
      });
    });

    it("shows the text of a class that describes itself, also in a field", () => {
      const { sceneBridge } = decodeInSwift("SwiftUI.AppSceneDelegate", sceneDelegate().handle) as Record<string, unknown>;
      expect(String(sceneBridge)).toMatch(/^SceneBridge: /);
    });

    it("shows the name of a class without a text with `decoder: string`", () => {
      expect(decodeInSwift(BOX, newBox(), { decoder: "string" })).toBe(BOX);
    });

    it("shows only the address of what is no object", () => {
      const memory = Memory.alloc(64);
      expect(decodeInSwift(BOX, memory)).toBe(memory.toString());
    });

    it("calls the methods that Objective-C can call too", () => {
      const text = ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String("https://example.org/a"));
      const url = ObjC.classes.NSURL.URLWithString_(text);

      expect(decodeInSwift("__C.NSURL", url.handle, { decoder: { call: ["host", "scheme"] } })).toEqual({ host: "example.org", scheme: "https" });
      expect(decodeInSwift(SESSION, newSession().handle, { decoder: { fields: ["logins"], call: "isProxy" } })).toEqual({
        logins: "0",
        isProxy: false,
      });
      expect(decodeInSwift(BOX, newBox(), { decoder: { call: "echo" } })).toEqual({ value: "7" });
    });

    it("checks an object that a field doesn't keep alive", () => {
      const type = `Swift.Unmanaged<${BOX}>`;
      const unmanaged = (object: NativePointer) => decodeInSwift(type, valueAt(metadataOf(Swift.type(type)!), Memory.alloc(8).writePointer(object)));
      const freed = Memory.alloc(64);
      expect(unmanaged(newBox())).toEqual({ _value: { value: "7" } });
      expect(unmanaged(freed)).toEqual({ _value: freed.toString() });
    });
  });
});
