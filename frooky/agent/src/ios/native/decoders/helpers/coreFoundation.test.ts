import ObjC from "frida-objc-bridge";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../../../shared/defaultValues";
import type { AgentContext } from "../../../../shared/hook/agentContext";
import { normalizeInputParams, normalizeInputReturn } from "../../../../shared/input/inputDecodableTypes";
import type { NativeHook } from "../../../../shared/native/hook/nativeHook";
import type { NativeHookEvent } from "../../../../shared/native/hook/nativeHookEvent";
import { NativeHookManager } from "../../../../shared/native/hook/nativeHookManager";
import type { DecoderChoice } from "../../../../shared/frookySettings";
import { NativeDecoderResolver } from "../../../../shared/native/decoders/framework/nativeDecoderResolver";
import { logger } from "../../../../shared/logger";
import { coreFoundation } from "./coreFoundation";
import { IOS_NATIVE_REGISTRY } from "../framework/iosNativeRegistry";

const decodeWith = (type: string, value: NativePointer, decoder?: DecoderChoice, objectId = false) =>
  new NativeDecoderResolver({ type, settings: { ...DEFAULT_BASE_DECODER_SETTINGS, decoder, objectId } }, IOS_NATIVE_REGISTRY)
    .resolveDecoder()
    .decode(value);
const decode = (type: string, value: NativePointer) => decodeWith(type, value);

const nsString = (text: string): ObjC.Object => ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String(text));

const pointerTo = (value: NativePointer): NativePointer => {
  const pointer = Memory.alloc(Process.pointerSize);
  pointer.writePointer(value);
  return pointer;
};

const AppArray = ObjC.registerClass({
  name: "FrookyCoreFoundationTestArray",
  super: ObjC.classes.NSArray,
  methods: {
    "- count": { types: "Q16@0:8", implementation: () => 1 as any },
    "- objectAtIndex:": { types: "@24@0:8Q16", implementation: () => nsString("a") as any },
    "- description": { types: "@16@0:8", implementation: () => nsString("of the app") as any },
  },
});

describe("the types of Core Foundation", () => {
  it("are objects", () => {
    const types = ["CFStringRef", "CFErrorRef *", "SecKeyRef", "id", "SEL", "GLfloat", "CGFloat", "CGRect", "CFIndex"];
    expect(types.filter((type) => coreFoundation.isType(type))).toEqual(["CFStringRef", "SecKeyRef", "id", "SEL"]);
  });
});

describe("values of Core Foundation", () => {
  it("decodes a Core Foundation value as the object it is", () => {
    expect(decode("CFStringRef", nsString("frooky").handle)).toEqual({ type: "CFStringRef", value: "frooky" });
    expect(decode("const CFStringRef", nsString("frooky").handle)).toEqual({ type: "const CFStringRef", value: "frooky" });
    expect(decode("CFTypeRef", nsString("frooky").handle)).toEqual({ type: "CFTypeRef", value: { type: "NSString", value: "frooky" } });
    expect(decode("CFTypeRef *", pointerTo(nsString("frooky").handle)).value).toEqual({ type: "NSString", value: "frooky" });
    const dictionary = ObjC.classes.NSMutableDictionary.dictionary();
    dictionary.setObject_forKey_(nsString("value"), nsString("key"));
    const value = { key: { type: "NSString", value: "value" } };
    expect(decode("CFDictionaryRef", dictionary.handle)).toEqual({ type: "CFDictionaryRef", value });
    expect(decode("CFTypeRef *", pointerTo(dictionary.handle)).value).toEqual({ type: "NSDictionary", value });
  });

  it("shows a collection that the app has written by its description, and by its elements with decoder: elements", () => {
    const array = AppArray.alloc().init().handle;

    expect(decode("CFArrayRef", array).value).toBe("of the app");
    expect(decodeWith("CFArrayRef", array, "elements").value).toEqual([{ type: "NSString", value: "a" }]);
  });

  it("applies an entry of the hook file for a type also to what a pointer to it points to", () => {
    const settingsByType = { CFStringRef: { decoder: "hex" } };
    const decoder = new NativeDecoderResolver(
      {
        ...{ type: "CFStringRef *", settingsByType, settings: DEFAULT_BASE_DECODER_SETTINGS },
      },
      IOS_NATIVE_REGISTRY,
    ).resolveDecoder();
    expect(decoder.decode(pointerTo(nsString("hi").handle)).value).toBe("0x6869");
    expect(decodeWith("CFStringRef *", pointerTo(nsString("hi").handle), "hex").value).toBe("0x6869");
  });

  it("decodes NULL", () => {
    expect(decode("CFDictionaryRef", NULL).value).toBe(null);
    expect(decode("CFTypeRef *", NULL).value).toBe(null);
    expect(decode("CFTypeRef *", pointerTo(NULL)).value).toBe(null);
  });

  it("shows the address of what isn't an object behind an out pointer", () => {
    const noObject = Memory.alloc(64);
    expect(decode("CFTypeRef *", pointerTo(noObject)).value).toBe(noObject.toString());
  });

  it("decodes a constant of a library behind an out pointer", () => {
    const constant = (name: string) => Module.getGlobalExportByName(name);

    expect(decode("CFTypeRef *", constant("kCFBooleanTrue")).value).toMatchObject({ value: true });
    expect(decode("CFStringRef *", constant("kCFRunLoopDefaultMode")).value).toBe("kCFRunLoopDefaultMode");
  });

  it("shows the address of what isn't an object, also with `objectId: true`", () => {
    const warnSpy = spyOn(logger, "warn");
    try {
      const noObject = Memory.alloc(64);
      for (const objectId of [false, true]) {
        expect(decodeWith("CFStringRef", noObject, undefined, objectId).value).toBe(noObject.toString());
        expect(decodeWith("id", noObject, undefined, objectId).value).toBe(noObject.toString());
      }
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("decodes any other type like a native hook", () => {
    expect(decode("int", ptr(7)).value).toBe(7);
  });

  it("adds the address of the object as its objectId, to an id next to its class and to any other object next to its value", () => {
    const array = ObjC.classes.NSArray.arrayWithObject_(nsString("a")).handle;
    const objectId = String(array);
    const value = [{ type: "NSString", value: "a" }];

    expect(decodeWith("id", array, undefined, true)).toEqual({ type: "id", value: `NSArray@${objectId}`, objectId });
    expect(decodeWith("CFArrayRef", array, undefined, true)).toEqual({ type: "CFArrayRef", value, objectId });
    expect(decodeWith("CFArrayRef", NULL, undefined, true)).toEqual({ type: "CFArrayRef", value: null });
  });

  it("takes no decoder that reads the memory at its address", () => {
    const warnSpy = spyOn(logger, "warn");
    try {
      const data = ObjC.classes.NSData.dataWithBytes_length_(Memory.allocUtf8String("abc"), 3).handle;
      expect(decodeWith("CFDataRef", data, "sockaddr").value).toBe("abc");
      expect(warnSpy.mock.calls.map(([message]) => message)).toEqual(["Decoder 'sockaddr' doesn't fit CFDataRef"]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("takes the decoders for text and bytes", () => {
    const data = ObjC.classes.NSData.dataWithBytes_length_(Memory.allocUtf8String("abc"), 3).handle;

    expect(decodeWith("CFDataRef", data, "string").value).toBe("abc");
    expect(decodeWith("CFDataRef", data, "hex").value).toBe("0x616263");
    expect(decodeWith("CFDataRef", data, "sha256").value).toEqual({ sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" });
    expect(decodeWith("CFStringRef", nsString("Hi").handle, "hex").value).toBe("0x4869");
  });
});

// Without a jailbreak, the functions of iOS can't be hooked.
const itWithInterceptor = Process.codeSigningPolicy === "required" ? it.skip : it;

itWithInterceptor("the event of a native hook has the class of an object that its declared type doesn't name", async () => {
  const events: NativeHookEvent[] = [];
  const agent = { targetReady: Promise.resolve(), addEventToLog: (event: NativeHookEvent) => events.push(event) } as unknown as AgentContext;
  const manager = new NativeHookManager({ build: () => ({ java: [], native: [] }) }, agent, IOS_NATIVE_REGISTRY);
  const text = nsString(`frooky-${Date.now()}`);
  const hash = new NativeFunction(Process.getModuleByName("CoreFoundation").getExportByName("CFHash"), "ulong", ["pointer"]);

  for (const [type, objectClass] of [
    ["CFTypeRef", "NSString"],
    ["CFStringRef", undefined],
  ] as const) {
    const declaration = {
      module: "CoreFoundation",
      symbol: "CFHash",
      params: normalizeInputParams([[type, "cf"]]),
      returns: normalizeInputReturn("CFHashCode"),
      hookSettings: DEFAULT_HOOK_SETTINGS,
      decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
    };
    const [resolution] = await manager.resolveHooks([declaration]);
    const hooks = (await resolution) as NativeHook[];
    manager.registerHooks(hooks);
    try {
      hash(text.handle);
    } finally {
      manager.unregisterHooks(hooks);
    }
    const args = events.splice(0).map((event) => JSON.parse(event.toJsonText()).argsIn[0]);
    expect(args).toContainEqual({ type, name: "cf", ...(objectClass && { objectClass }), value: String(text) });
  }
});
