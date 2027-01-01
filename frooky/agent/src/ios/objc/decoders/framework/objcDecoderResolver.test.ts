import ObjC from "frida-objc-bridge";
import { DEFAULT_BASE_DECODER_SETTINGS } from "../../../../shared/defaultValues";
import { withDecoders } from "../../../../shared/decoders/framework/decoderChoice";
import type { DecodeSettings } from "../../../../shared/decoders/framework/decoderTypes";
import { MAX_DEPTH_MARKER } from "../../../../shared/decoders/framework/expansionLimit";
import type { DecoderChoice } from "../../../../shared/frookySettings";
import type { InputParamSettings } from "../../../../shared/input/inputSettings";
import { normalizeValueSettings } from "../../../../shared/input/inputSettings";
import type { InputTypes } from "../../../../shared/input/inputTypes";
import { readTypes } from "../../../../shared/input/inputTypes";
import { logger } from "../../../../shared/logger";
import { isMainThread } from "../../../../shared/jsThread";
import { sleepMilliseconds } from "../../../../shared/utils";
import type { StructLayout } from "../../objcBridgeWorkarounds";
import { layoutFromEncoding } from "../../objcBridgeWorkarounds";
import { objcClassNamesInModules } from "../../objcClasses";
import type { ObjcDecodable } from "./objcDecoderResolver";
import { ObjcDecoder } from "../objcDecoder";
import { ObjcDecoderResolver } from "./objcDecoderResolver";
import { OBJC_REGISTRY } from "./objcRegistry";
import { objcObjects, typeOfObject } from "../helpers/objcObjects";

type TestSettings = InputParamSettings<DecoderChoice> & { name?: string; types?: InputTypes; encoding?: string };

// A Simulator that has just booted takes seconds to create the first text field or text view.
const FIRST_USE_TIMEOUT_MS = 30_000;

function decoderFor(type: string, { name, types, encoding, ...settings }: TestSettings = {}) {
  const { definitions, settings: settingsByType } = readTypes(types);
  const decodable: ObjcDecodable = {
    ...{ type, name, types: definitions, settingsByType, settings: normalizeValueSettings(settings, DEFAULT_BASE_DECODER_SETTINGS) },
    structLayout: encoding ? (layoutFromEncoding(encoding) as StructLayout) : undefined,
  };
  return new ObjcDecoderResolver(decodable).resolveDecoder();
}

const decode = (type: string, value: ObjC.Object | NativePointer, settings?: TestSettings) =>
  decoderFor(type, settings).decode(value instanceof NativePointer ? value : value.handle).value;

const nsString = (text: string): ObjC.Object => ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String(text));

const nsData = (bytes: number[]): ObjC.Object => {
  if (bytes.length === 0) return ObjC.classes.NSData.data();
  const buffer = Memory.alloc(bytes.length);
  buffer.writeByteArray(bytes);
  return ObjC.classes.NSData.dataWithBytes_length_(buffer, bytes.length);
};

const nsArray = (...items: ObjC.Object[]): ObjC.Object => {
  const array = ObjC.classes.NSMutableArray.array();
  for (const item of items) array.addObject_(item);
  return array;
};

const nsNumber = (value: number): ObjC.Object => ObjC.classes.NSNumber.numberWithInt_(value);

// The bridge disposes a class that nothing refers to any more, and a new class can then get its address, for which frooky knows
// the first one.
const registeredClasses: ObjC.Object[] = [];

function registerClass(definition: ObjC.ClassSpec<any>): ObjC.Object {
  const cls = ObjC.registerClass(definition);
  registeredClasses.push(cls);
  return cls;
}

const nsDictionary = (entries: Record<string, ObjC.Object>): ObjC.Object => {
  const dictionary = ObjC.classes.NSMutableDictionary.dictionary();
  for (const [key, value] of Object.entries(entries)) dictionary.setObject_forKey_(value, nsString(key));
  return dictionary;
};

function runOnMain<T>(work: () => T): Promise<T> {
  if (ObjC.classes.NSThread.isMainThread()) return Promise.resolve(work());
  return new Promise<T>((resolve, reject) => {
    ObjC.schedule(ObjC.mainQueue, () => {
      try {
        resolve(work());
      } catch (e) {
        reject(e);
      }
    });
  });
}

describe("ObjcDecoderResolver", () => {
  let warnSpy: Mock;
  beforeEach(() => {
    warnSpy = spyOn(logger, "warn");
  });
  afterEach(() => {
    warnSpy.mockRestore();
  });
  const warnings = () => warnSpy.mock.calls.map(([message]) => String(message));

  it("lets C pointers be sliced, but no objects", () => {
    expect(decoderFor("const void *").isSliceable).toBe(true);
    expect(decoderFor("int").isSliceable).toBe(false);
    expect(decoderFor("NSData *").isSliceable).toBe(false);
  });

  describe("addresses of something that is no object", () => {
    const garbage = (): NativePointer => {
      const memory = Memory.alloc(64);
      memory.writeByteArray(new Array(64).fill(0x41));
      return memory;
    };
    // Frida frees memory of its own once JavaScript no longer has its address, also if other memory has it.
    const kept: NativePointer[] = [];
    const pointerTo = (value: NativePointer) => {
      kept.push(value);
      return Memory.alloc(Process.pointerSize).writePointer(value);
    };
    const inMalloc = (): NativePointer => {
      const malloc = new NativeFunction(Module.getGlobalExportByName("malloc"), "pointer", ["size_t"]);
      return malloc(64).writeByteArray(new Array(64).fill(0x41));
    };

    it("are shown as they are, whatever class the hook file declares", () => {
      const noObjects = [garbage(), pointerTo(garbage()), pointerTo(pointerTo(garbage())), inMalloc(), Process.mainModule.base, ptr(0x1000), ptr(1)];

      for (const address of noObjects) {
        expect(decode("sqlite3 *", address)).toBe(address.toString());
        expect(decode("id", address)).toEqual({ type: "void *", value: address.toString() });
        expect(decode("NSData *", address, { decoder: "hex" })).toBe(address.toString());
        expect(decode("id", address, { decoder: "objectId" })).toEqual({ type: "void *", value: address.toString() });
      }
    });

    it("are shown as they are, also if they lead to an object or to themselves", () => {
      const emptyList = Memory.alloc(2 * Process.pointerSize);
      emptyList.writePointer(emptyList).add(Process.pointerSize).writePointer(emptyList);
      const object = ObjC.classes.NSObject.alloc().init().handle;

      for (const address of [pointerTo(object), pointerTo(pointerTo(object)), emptyList, pointerTo(emptyList)]) {
        expect(decode("id", address)).toEqual({ type: "void *", value: address.toString() });
      }
    });

    // In a zone of its own, as another thread of the app could get the memory for a new object otherwise.
    const freedObject = (): NativePointer => {
      const call = (name: string, returnType: NativeFunctionReturnType, argTypes: NativeFunctionArgumentType[]) =>
        new NativeFunction(Module.getGlobalExportByName(name), returnType, argTypes) as (...args: any[]) => any;
      const zone = call("malloc_create_zone", "pointer", ["size_t", "uint"])(0, 0);
      const memory: NativePointer = call("malloc_zone_calloc", "pointer", ["pointer", "size_t", "size_t"])(zone, 1, 64);
      const object: NativePointer = call("objc_constructInstance", "pointer", ["pointer", "pointer"])(ObjC.classes.NSObject.handle, memory);
      expect(decode("NSObject **", pointerTo(object))).toMatchObject({ type: "NSObject" });
      call("objc_destructInstance", "pointer", ["pointer"])(object);
      call("malloc_zone_free", "void", ["pointer", "pointer"])(zone, object);
      return object;
    };

    it("are shown as they are behind a pointer, also of a freed object", () => {
      const freed = freedObject();

      for (const address of [garbage(), inMalloc(), ptr(0x1000), freed]) {
        expect(decode("NSError **", pointerTo(address))).toBe(address.toString());
      }
      expect(decode("NSError **", pointerTo(NULL))).toBeNull();
    });

    it("aren't confused with a constant or a class", () => {
      const reason = Module.getGlobalExportByName("NSInvalidArgumentException");

      expect(decode("id *", reason)).toMatchObject({ value: "NSInvalidArgumentException" });
      expect(decode("id *", pointerTo(ObjC.classes.NSString.handle))).toEqual({ type: "Class", value: "NSString" });
      expect(decode("SEL *", pointerTo(ObjC.selector("length")))).toBe("length");
    });
  });

  describe("decoder: call", () => {
    const url = () => ObjC.classes.NSURL.URLWithString_(nsString("https://example.org:8443/api?id=7"));
    function request(): ObjC.Object {
      const object = ObjC.classes.NSMutableURLRequest.requestWithURL_(url());
      object.setHTTPMethod_(nsString("POST"));
      object.setValue_forHTTPHeaderField_(nsString("Bearer abc123"), nsString("Authorization"));
      return object;
    }
    const callOn = (object: ObjC.Object, call: unknown, type = "id") => decode(type, object, { decoder: { call } });

    it("shows what methods without arguments return, by the type that a property declares", () => {
      expect(callOn(request(), ["HTTPMethod", "URL", "allHTTPHeaderFields", "timeoutInterval"], "NSURLRequest *")).toEqual({
        ...{ HTTPMethod: "POST", URL: "https://example.org:8443/api?id=7", timeoutInterval: 60 },
        allHTTPHeaderFields: { Authorization: { type: "NSString", value: "Bearer abc123" } },
      });
      expect(callOn(url(), ["scheme", ["host", "server"], "port", "fragment"])).toEqual({
        ...{ scheme: "https", server: "example.org", port: 8443, fragment: null },
      });
    });

    it("reads numbers, booleans and structs", () => {
      const value = ObjC.classes.NSNumber.numberWithDouble_(-1.5);
      expect(callOn(value, ["doubleValue", "floatValue", "intValue", "boolValue"])).toEqual({
        ...{ doubleValue: -1.5, floatValue: -1.5, intValue: -1, boolValue: true },
      });
      const range = ObjC.classes.NSValue.valueWithRange_([3, 4] as never);
      expect(callOn(range, ["rangeValue"])).toEqual({ rangeValue: { location: 3, length: 4 } });
    });

    it("selects the properties with a pattern, and applies to every object of a class in types", () => {
      expect(callOn(request(), "HTTPMeth*")).toEqual({ HTTPMethod: "POST" });
      const types: InputTypes = { NSURL: { decoder: { call: "host" } } };
      expect(decode("NSURLRequest *", request(), { types, decoder: { call: "URL" } })).toEqual({ URL: { host: "example.org" } });
    });

    it("calls no method that returns an object for the caller to free, by the names of ARC", () => {
      const returnsText = { retType: "object" as const, argTypes: [], implementation: () => nsString("text") };
      const cls = registerClass({
        name: `FrookyTestOwned${Date.now()}`,
        super: ObjC.classes.NSObject,
        methods: {
          ...Object.fromEntries(["copyToken", "newToken", "_copyToken", "copyright", "newsText"].map((name) => [`- ${name}`, returnsText])),
        },
      });
      const object = cls.alloc().init();

      expect(callOn(object, ["copyright", "newsText"])).toMatchObject({ copyright: { value: "text" }, newsText: { value: "text" } });
      expect(warnSpy).not.toHaveBeenCalled();
      for (const name of ["copyToken", "newToken", "_copyToken"]) {
        callOn(object, name);
        expect(String(warnSpy.mock.calls.at(-1))).toContain(`no method '${name}' without arguments`);
      }
    });

    it("warns about a method that is missing, needs arguments, returns nothing or manages memory", () => {
      const object = url();
      for (const name of ["nope", "isEqual:", "removeAllCachedResourceValues", "release", "dealloc"]) {
        expect(callOn(object, name)).toEqual(decode("id", object));
        expect(String(warnSpy.mock.calls.at(-1))).toContain(`no method '${name}' without arguments`);
      }
    });

    it(
      "calls protocol methods forwarded at runtime on UITextField and UITextView",
      async () => {
        const callSpec = [
          "isSecureTextEntry",
          [
            "autocorrectionType",
            {
              decoder: {
                constant: {
                  UITextAutocorrectionTypeDefault: 0,
                  UITextAutocorrectionTypeNo: 1,
                  UITextAutocorrectionTypeYes: 2,
                },
              },
            },
          ],
        ];

        const { fieldResult, viewResult, hasDirectMethod } = await runOnMain(() => {
          const textField = ObjC.classes.UITextField.alloc().init();
          textField.setSecureTextEntry_(true);
          textField.setAutocorrectionType_(1);

          const textView = ObjC.classes.UITextView.alloc().init();
          textView.setSecureTextEntry_(false);
          textView.setAutocorrectionType_(2);

          return {
            hasDirectMethod: !ObjC.api.class_getInstanceMethod(ObjC.classes.UITextField.handle, ObjC.selector("isSecureTextEntry")).isNull(),
            fieldResult: decode("UITextField *", textField, { decoder: { call: callSpec } }),
            viewResult: decode("UITextView *", textView, { decoder: { call: callSpec } }),
          };
        });

        expect(hasDirectMethod).toBe(false);
        expect(fieldResult).toEqual({ isSecureTextEntry: true, autocorrectionType: "UITextAutocorrectionTypeNo" });
        expect(viewResult).toEqual({ isSecureTextEntry: false, autocorrectionType: "UITextAutocorrectionTypeYes" });
        expect(warnings()).toEqual([]);
      },
      FIRST_USE_TIMEOUT_MS,
    );

    it("omits unimplemented @optional protocol methods cleanly without throwing unrecognized selector", () => {
      const suffix = Date.now();
      const protoName = `FrookyOptionalTraits${suffix}`;
      const allocateProtocol = new NativeFunction(Module.getGlobalExportByName("objc_allocateProtocol"), "pointer", ["pointer"]);
      const addMethodDescription = new NativeFunction(Module.getGlobalExportByName("protocol_addMethodDescription"), "void", [
        "pointer",
        "pointer",
        "pointer",
        "bool",
        "bool",
      ]);
      const registerProtocol = new NativeFunction(Module.getGlobalExportByName("objc_registerProtocol"), "void", ["pointer"]);
      const addProtocol = new NativeFunction(Module.getGlobalExportByName("class_addProtocol"), "bool", ["pointer", "pointer"]);

      const proto = allocateProtocol(Memory.allocUtf8String(protoName));
      // Required `label` and `@optional` `optionalHint` (`isRequiredMethod = 0`, `isInstanceMethod = 1`).
      addMethodDescription(proto, ObjC.selector("label"), Memory.allocUtf8String("@@:"), 1, 1);
      addMethodDescription(proto, ObjC.selector("optionalHint"), Memory.allocUtf8String("@@:"), 0, 1);
      registerProtocol(proto);

      const PartialClass = registerClass({
        name: `FrookyPartialConformer${suffix}`,
        super: ObjC.classes.NSObject,
        methods: {
          "- label": { retType: "object", argTypes: [], implementation: () => nsString("partial") as any },
        },
      });
      addProtocol(PartialClass.handle, proto);

      const FullClass = registerClass({
        name: `FrookyFullConformer${suffix}`,
        super: ObjC.classes.NSObject,
        methods: {
          "- label": { retType: "object", argTypes: [], implementation: () => nsString("full") as any },
          "- optionalHint": { retType: "object", argTypes: [], implementation: () => nsString("present") as any },
        },
      });
      addProtocol(FullClass.handle, proto);

      const partial = PartialClass.alloc().init();
      const full = FullClass.alloc().init();

      expect(decode(`${PartialClass.$className} *`, partial, { decoder: { call: ["label", "optionalHint"] } })).toEqual({
        label: { type: "NSString", value: "partial" },
      });
      expect(decode(`${PartialClass.$className} *`, partial, { decoder: { call: ["optionalHint"] } })).toEqual({});
      expect(decode(`${FullClass.$className} *`, full, { decoder: { call: ["label", "optionalHint"] } })).toEqual({
        label: { type: "NSString", value: "full" },
        optionalHint: { type: "NSString", value: "present" },
      });
      expect(warnings()).toEqual([]);
    });
  });

  describe("a decoder for a class", () => {
    class RequestDecoder extends ObjcDecoder {
      static override readonly types = ["NSURLRequest"];

      decode(request: ObjC.Object, settings: DecodeSettings) {
        const { URL, HTTPBody, timeoutInterval } = this.callMethods(request, "URL", "HTTPBody", "timeoutInterval");
        const [method] = this.toText(request.HTTPMethod(), settings);
        return {
          method: method.toLowerCase(),
          url: URL,
          body: HTTPBody,
          timeout: timeoutInterval,
          host: this.decodeAs("NSString *", request.URL().host()),
        };
      }
    }
    const known = OBJC_REGISTRY as Record<string, unknown>;
    beforeAll(() => {
      Object.assign(known, withDecoders({}, { RequestDecoder }));
    });
    afterAll(() => {
      delete known.NSURLRequest;
    });

    it("gets the object as one of Frida, and applies to its subclasses", () => {
      const request = ObjC.classes.NSMutableURLRequest.requestWithURL_(ObjC.classes.NSURL.URLWithString_(nsString("https://example.org/path")));
      request.setHTTPMethod_(nsString("POST"));
      request.setTimeoutInterval_(2.5);
      const decoded = {
        method: "post",
        url: "https://example.org/path",
        body: null,
        timeout: 2.5,
        host: "example.org",
      };

      expect(decode("NSURLRequest *", request)).toEqual(decoded);
      expect(decode("NSArray *", nsArray(request))).toEqual([{ type: "NSURLRequest", value: decoded }]);
    });
  });

  describe("a UITextField and a UITextView", () => {
    const FIELD = { text: "secret", placeholder: "Password", accessibilityIdentifier: "login.password", isSecureTextEntry: true };
    const VIEW = { text: "note", accessibilityIdentifier: null, isSecureTextEntry: false };

    function newTextField(textFieldClass: ObjC.Object = ObjC.classes.UITextField): ObjC.Object {
      const field = textFieldClass.alloc().init();
      field.setText_(nsString("secret"));
      field.setPlaceholder_(nsString("Password"));
      field.setAccessibilityIdentifier_(nsString("login.password"));
      field.setSecureTextEntry_(true);
      return field;
    }

    function newTextView(): ObjC.Object {
      const view = ObjC.classes.UITextView.alloc().init();
      view.setText_(nsString("note"));
      return view;
    }

    it(
      "are shown by their text and what identifies them, without changing them",
      async () => {
        const shown = await runOnMain(() => {
          const field = newTextField();
          const before = field.description().toString();
          const values = [decode("UITextField *", field), decode("UITextView *", newTextView()), decode("id", field)];
          const empty = decode("UITextField *", ObjC.classes.UITextField.alloc().init());
          return { values, empty, isUnchanged: field.description().toString() === before };
        });

        expect(shown.values).toEqual([FIELD, VIEW, { type: "UITextField", value: FIELD }]);
        expect(shown.empty).toEqual({ text: "", placeholder: null, accessibilityIdentifier: null, isSecureTextEntry: false });
        expect(shown.isUnchanged).toBe(true);
        expect(warnings()).toEqual([]);
      },
      FIRST_USE_TIMEOUT_MS,
    );

    it(
      "are shown in the same way as an object of a subclass of iOS",
      async () => {
        // SwiftUI has this class for its TextField.
        const swiftUiField = ObjC.classes["SwiftUI.UIKitTextField"];
        const shown = await runOnMain(() => decode("UITextField *", newTextField(swiftUiField)));

        expect(shown).toEqual(FIELD);
      },
      FIRST_USE_TIMEOUT_MS,
    );

    it(
      "are shown by their description outside the main thread",
      async () => {
        const [field, view] = await runOnMain(() => [newTextField(), newTextView()]);
        // The test would go on where the last one ended.
        await sleepMilliseconds(1);
        expect(isMainThread()).toBe(false);

        expect(decode("UITextField *", field)).toMatch(/^<UITextField: 0x/);
        expect(decode("UITextView *", view)).toMatch(/^<UITextView: 0x/);
        expect(warnings()).toEqual([]);
      },
      FIRST_USE_TIMEOUT_MS,
    );

    it(
      "are shown by their description if the app has replaced a method that would run, but not another one",
      async () => {
        const called: string[] = [];
        const subclassWith = (name: string, method: string, retType: string, implementation: () => any) =>
          registerClass({
            name: `FrookyTextField${name}${Date.now()}`,
            super: ObjC.classes.UITextField,
            methods: { [`- ${method}`]: { retType, argTypes: [], implementation: () => (called.push(method), implementation()) } },
          });
        const Overriding = [
          subclassWith("Placeholder", "placeholder", "object", () => nsString("of the app")),
          subclassWith("Secure", "isSecureTextEntry", "bool", () => 0),
        ];
        const respondsToSelector = function (this: { super: ObjC.Object }, selector: NativePointer) {
          called.push("respondsToSelector:");
          return this.super.respondsToSelector_(selector);
        };
        Overriding.push(
          registerClass({
            name: `FrookyTextFieldResponds${Date.now()}`,
            super: ObjC.classes.UITextField,
            methods: { "- respondsToSelector:": { retType: "bool", argTypes: ["pointer"], implementation: respondsToSelector as any } },
          }),
        );
        const Other = subclassWith("Other", "description", "object", () => nsString("of the app"));

        const callsOf = (work: () => unknown): string[] => {
          called.length = 0;
          work();
          return [...called];
        };

        const results = await runOnMain(() =>
          [...Overriding, Other].map((cls) => {
            const field = newTextField(cls);
            let shown: any;
            return { calls: callsOf(() => (shown = decode("UITextField *", field))), callsOfDescription: callsOf(() => field.description()), shown };
          }),
        );

        const [other, ...overriding] = results.reverse();
        for (const { shown, calls, callsOfDescription } of overriding) {
          expect(String(shown)).toMatch(/^<FrookyTextField/);
          // The description of UIKit asks for them too.
          expect(calls).toEqual(callsOfDescription);
        }
        expect(other.shown).toEqual(FIELD);
        expect(other.calls).toEqual([]);
      },
      FIRST_USE_TIMEOUT_MS,
    );

    it("are shown as a hook file says", async () => {
      const shown = await runOnMain(() => decode("UITextField *", newTextField(), { types: { UITextField: { decoder: { call: "placeholder" } } } }));

      expect(shown).toEqual({ placeholder: "Password" });
    });
  });

  describe("objects without a description of their own", () => {
    const call = (name: string, returnType: NativeFunctionReturnType, argTypes: NativeFunctionArgumentType[]) =>
      new NativeFunction(Module.getGlobalExportByName(name), returnType, argTypes) as (...args: any[]) => any;

    // As the compiler makes it from an @interface with these fields.
    function classWithFields(name: string, superclass: ObjC.Object, fields: Record<string, string>): ObjC.Object {
      const known = ObjC.classes[name];
      if (known) return known;
      const cls = call("objc_allocateClassPair", "pointer", ["pointer", "pointer", "size_t"])(superclass.handle, Memory.allocUtf8String(name), 0);
      const addField = call("class_addIvar", "bool", ["pointer", "pointer", "size_t", "uint8", "pointer"]);
      const sizeOf = Memory.alloc(16);
      for (const [field, encoding] of Object.entries(fields)) {
        call("NSGetSizeAndAlignment", "pointer", ["pointer", "pointer", "pointer"])(Memory.allocUtf8String(encoding || "q"), sizeOf, NULL);
        addField(cls, Memory.allocUtf8String(field), sizeOf.readU64().toNumber(), 3, Memory.allocUtf8String(encoding));
      }
      call("objc_registerClassPair", "void", ["pointer"])(cls);
      return new ObjC.Object(cls);
    }

    const offsetOf = (cls: ObjC.Object, field: string): number => {
      const ivar = call("class_getInstanceVariable", "pointer", ["pointer", "pointer"])(cls.handle, Memory.allocUtf8String(field));
      return ObjC.api.ivar_getOffset(ivar).toInt32();
    };
    const fieldOf = (object: ObjC.Object, field: string) => object.handle.add(offsetOf(object.$class, field));

    const User = () => classWithFields("FrookyTestUser", ObjC.classes.NSObject, { _name: '@"NSString"', _next: '@"FrookyTestUser"' });
    const Session = () =>
      classWithFields("FrookyTestSession", ObjC.classes.NSObject, {
        _token: '@"NSString"',
        _userId: "q",
        _isAdmin: "B",
        _user: '@"FrookyTestUser"',
        _delegate: '@"<NSCopying>"',
        _any: "@",
        _range: '{_NSRange="location"Q"length"Q}',
        _point: '{Point3="x"i"y"i}',
        _suite: "^{__CFString=}",
        _vector: "",
        _union: "(Value=iq)",
        _secret: '{basic_string<char>="__data_"*}',
      });

    const keepAlive: ObjC.Object[] = [];
    const retained = (object: ObjC.Object): ObjC.Object => {
      keepAlive.push(object.retain());
      return object;
    };

    function session(): ObjC.Object {
      const object = Session().alloc().init();
      const user = User().alloc().init();
      fieldOf(user, "_name").writePointer(retained(nsString("alice")).handle);
      fieldOf(object, "_token").writePointer(retained(nsString("eyJ")).handle);
      fieldOf(object, "_userId").writeS64(42);
      fieldOf(object, "_isAdmin").writeU8(1);
      fieldOf(object, "_user").writePointer(user.handle);
      fieldOf(object, "_any").writePointer(retained(nsNumber(7)).handle);
      fieldOf(object, "_range").writeU64(1).add(8).writeU64(2);
      fieldOf(object, "_point").writeS32(3).add(4).writeS32(4);
      fieldOf(object, "_suite").writePointer(retained(nsString("suite")).handle);
      return object;
    }

    it("are shown by their fields, also by those of the fields", () => {
      expect(decode("FrookyTestSession *", session())).toEqual({
        ...{ _token: "eyJ", _userId: 42, _isAdmin: true, _user: { _name: "alice" } },
        ...{ _any: { type: "NSNumber", value: 7 }, _range: { location: 1, length: 2 }, _point: { x: 3, y: 4 }, _suite: "suite" },
        ...{ _vector: "[type not found, not decoded]", _union: "[union Value not decoded]", _secret: "[struct basic_string<char> not decoded]" },
      });
      expect(decode("id", session())).toMatchObject({ type: "FrookyTestSession", value: { _token: "eyJ" } });
    });

    it("are shown by the fields that the hook file names, and by their description with decoder: string", () => {
      const fields = { fields: [["_token", "token", { decoder: "hex" }], "_userId"] } as DecoderChoice;
      const object = session();

      expect(decode("FrookyTestSession *", object, { decoder: fields })).toEqual({ token: "0x65794a", _userId: 42 });
      expect(decode("id", object, { types: { FrookyTestSession: { decoder: { fields: ["_userId"] } } } })).toMatchObject({
        value: { _userId: 42 },
      });
      expect(decode("id", object, { decoder: "string" })).toMatch(/^<FrookyTestSession: 0x[0-9a-f]+>$/);
      expect(decode("NSArray *", nsArray(object))).toMatchObject([{ type: "FrookyTestSession", value: { _userId: 42 } }]);
    });

    it("are shown by up to 50 fields, without counting those that can't be decoded", () => {
      const fieldsOf = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`_${i}`, "q"]));
      const [allowed, tooMany] = [50, 51].map((count) =>
        classWithFields(`FrookyTestFields${count}`, ObjC.classes.NSObject, { ...fieldsOf(count), _union: "(Value=iq)" })
          .alloc()
          .init(),
      );

      expect(Object.keys(decode("id", allowed).value)).toHaveLength(51);
      expect(decode("id", tooMany).value).toMatch(/^FrookyTestFields51@0x/);
    });

    it("are shown with both fields if a subclass has one of the same name, and the class of the hidden one", () => {
      const Base = classWithFields("FrookyTestBase", ObjC.classes.NSObject, { _a: "q", _b: "q" });
      const Sub = classWithFields("FrookyTestSub", Base, { _a: "q" });
      const object = Sub.alloc().init();
      object.handle.add(offsetOf(Base, "_a")).writeS64(1).add(8).writeS64(2);
      fieldOf(object, "_a").writeS64(3);

      expect(decode("FrookyTestSub *", object)).toEqual({ _a: 3, "FrookyTestBase._a": 1, _b: 2 });
      expect(decode("FrookyTestSub *", object, { decoder: { fields: "_a" } })).toEqual({ _a: 3, "FrookyTestBase._a": 1 });
      expect(decode("FrookyTestSub *", object, { decoder: { fields: [["FrookyTestBase._a", "a"]] } })).toEqual({ a: 1 });
    });

    it("are shown by their class and id after two levels, or without fields", () => {
      const [first, second, third] = [1, 2, 3].map(() => User().alloc().init());
      fieldOf(first, "_next").writePointer(second.handle);
      fieldOf(second, "_next").writePointer(third.handle);
      const id = String(third.handle);

      expect(decode("FrookyTestUser *", first)).toEqual({ _next: { _next: `FrookyTestUser@${id}` } });
      expect(decode("NSObject *", ObjC.classes.NSObject.alloc().init())).toMatch(/^NSObject@0x[0-9a-f]+$/);
    });

    it("show the address of a field whose object is no longer one", () => {
      const object = User().alloc().init();
      const noObject = Memory.alloc(16);
      fieldOf(object, "_next").writePointer(noObject);

      expect(decode("FrookyTestUser *", object)).toEqual({ _next: noObject.toString() });
    });

    it("are shown by the description if a subclass has one", () => {
      const name = "FrookyTestDescribedUser";
      const Described =
        ObjC.classes[name] ??
        registerClass({
          name,
          super: User(),
          methods: { "- description": { retType: "object", argTypes: [], implementation: () => nsString("a user") as any } },
        });

      expect(decode("FrookyTestDescribedUser *", Described.alloc().init())).toBe("a user");
    });
  });

  describe("objects of a class of the app", () => {
    const called: string[] = [];
    const logged =
      <T>(method: string, result: (...args: any[]) => T) =>
      (...args: any[]) => (called.push(method), result(...args));
    const callsOf = (work: () => unknown): string[] => {
      called.length = 0;
      work();
      return [...called];
    };

    // Lists and a map with one entry, by the methods that a subclass has to have.
    const count = { types: "Q16@0:8", implementation: logged("count", () => 1) as any };
    const at = { types: "@24@0:8Q16", implementation: logged("objectAtIndex:", () => nsString("a")) as any };
    const enumerator = (method: string) => ({
      types: "@16@0:8",
      implementation: logged(method, () => nsArray(nsString("a")).objectEnumerator()) as any,
    });
    const COLLECTIONS: Record<string, Record<string, ObjC.MethodSpec<any>>> = {
      NSArray: { "- count": count, "- objectAtIndex:": at },
      NSOrderedSet: { "- count": count, "- objectAtIndex:": at },
      NSSet: { "- count": count, "- objectEnumerator": enumerator("objectEnumerator") },
      NSDictionary: {
        ...{ "- count": count, "- keyEnumerator": enumerator("keyEnumerator") },
        "- objectForKey:": { types: "@24@0:8@16", implementation: logged("objectForKey:", () => nsString("a")) as any },
      },
    };

    for (const [superclass, methods] of Object.entries(COLLECTIONS)) {
      it(`shows an ${superclass} that the app has written by its description, and by its elements with decoder: elements`, () => {
        const description = { types: "@16@0:8", implementation: logged("description", () => nsString("of the app")) as any };
        const cls = registerClass({
          name: `FrookyTest${superclass}`,
          super: ObjC.classes[superclass],
          methods: { ...methods, "- description": description },
        });
        const collection = cls.alloc().init();
        let shown: unknown;

        expect(callsOf(() => (shown = decode(`${superclass} *`, collection)))).toEqual(["description"]);
        expect(shown).toBe("of the app");
        const element = { type: "NSString", value: "a" };
        expect(decode(`${superclass} *`, collection, { decoder: "elements" })).toEqual(superclass === "NSDictionary" ? { a: element } : [element]);
      });
    }

    it("shows an array of iOS by its elements, also if the app has replaced a method of its class", () => {
      const array = ObjC.classes.NSArray.arrayWithObject_(nsString("a"));
      const method = array["- objectAtIndex:"];
      const { implementation, handle } = method;
      const replacement = new NativeCallback((self, sel, index) => implementation(self, sel, index), "pointer", ["pointer", "pointer", "size_t"]);
      ObjC.api.method_setImplementation(handle, replacement);
      try {
        expect(decode("NSArray *", array)).toEqual([{ type: "NSString", value: "a" }]);
      } finally {
        ObjC.api.method_setImplementation(handle, implementation);
      }
    });

    // A class that the runtime only knows by its mangled name, with its shorter names.
    const MANGLED_NAMES: [kind: string, mangledName: string, name: string, shorter: string[]][] = [
      ["nested", "_TtCV13FrookyTestApp7WebView11Coordinator", "FrookyTestApp.WebView.Coordinator", ["WebView.Coordinator", "Coordinator"]],
      ["private", "_TtC13FrookyTestAppP33_0123456789ABCDEF0123456789ABCDEF6Hidden", "FrookyTestApp.Hidden", ["Hidden"]],
      ["nested in an extension", "_TtCE13FrookyTestAppV10Foundation3URL5Entry", "Foundation.URL.Entry", ["URL.Entry", "Entry"]],
      ["generic", "_TtGC13FrookyTestApp3BoxSi_", "FrookyTestApp.Box<Swift.Int>", ["FrookyTestApp.Box", "Box"]],
      [
        "nested generic",
        "_TtGCC13FrookyTestApp5Outer5InnerSi_Sb_",
        "FrookyTestApp.Outer<Swift.Int>.Inner<Swift.Bool>",
        ["FrookyTestApp.Outer.Inner", "Outer.Inner", "Inner"],
      ],
    ];
    for (const [kind, mangledName, name, shorter] of MANGLED_NAMES) {
      it(`names a ${kind} class of Swift as in Swift, also in types and in a declared type`, () => {
        const object = registerClass({ name: mangledName }).alloc().init();
        const description = object.description().toString();
        const { type, value } = decode("id", object) as { type: string; value: string };

        expect([type, value.split("@")[0]]).toEqual([name, name]);
        for (const key of [name, ...shorter, mangledName]) {
          expect(decode("id", object, { types: { [key]: { decoder: "string" } } })).toEqual({ type: name, value: description });
        }
        for (const declared of [...shorter, mangledName]) expect(decode(`${declared} *`, object)).toBe(value);
      });
    }

    it("names an object of a class of iOS that only has a mangled name by its public superclass", () => {
      const inSwiftUI = objcClassNamesInModules([Process.getModuleByName("SwiftUI")]);
      const mangledName = inSwiftUI.find((name) => name.startsWith("_TtC") && ObjC.classes[name].$superClass?.$className === "UIView")!;
      const object = Memory.alloc(64).writePointer(ObjC.classes[mangledName].handle);

      expect(objcObjects.shownType!(typeOfObject(object))).toBe("UIView");
    });

    it("doesn't show an object as one of iOS because its class has the same name in another module", () => {
      const cls = registerClass({
        name: "FrookyTestApp.NSString",
        methods: {
          "- length": { types: "Q16@0:8", implementation: logged("length", () => 4) as any },
          "- UTF8String": { types: "*16@0:8", implementation: logged("UTF8String", () => Memory.allocUtf8String("text")) as any },
        },
      });
      const object = cls.alloc().init();
      let shown: unknown;

      expect(callsOf(() => (shown = decode("id", object)))).toEqual([]);
      expect(shown).toMatchObject({ type: "FrookyTestApp.NSString" });
      expect(decode("NSString *", object, { types: { NSString: { decoder: "string" } } })).toEqual(shown);
    });
  });

  describe("objects", () => {
    it("decodes an NSString as its text", () => {
      expect(decode("NSString *", nsString("Welcome OWASP MASCon"))).toBe("Welcome OWASP MASCon");
    });

    it("keeps the runtime class of a value declared as id", () => {
      expect(decode("id", nsString("abc"))).toEqual({ type: "NSString", value: "abc" });
      expect(decode("id", nsNumber(42))).toEqual({ type: "NSNumber", value: 42 });
    });

    it("decodes a value whose declared type has the qualifiers of a header", () => {
      const point = Memory.alloc(16);
      point.writeDouble(1).add(8).writeDouble(2);

      expect(decode("__kindof NSString *", nsString("abc"))).toBe("abc");
      expect(decode("inout CGPoint *", point)).toEqual({ x: 1, y: 2 });
    });

    it("cuts an NSString at maxLength", () => {
      expect(decode("NSString *", nsString("frooky"), { maxLength: 3 })).toBe("fro...");
      expect(decode("NSString *", nsString("a🙂b"), { maxLength: 2 })).toBe("a...");
      expect(decode("NSString *", nsString("a🙂b"), { maxLength: 1 })).toBe("a...");
    });

    it("decodes a text that has no C string: with half of a surrogate pair, or a NUL character", () => {
      const half = nsString("a🙂").substringToIndex_(2);
      expect(decode("NSString *", half)).toBe("a\ud83d");
      expect(decode("NSString *", half, { decoder: "hex" })).toBe("0x61eda0bd");
      const characters = Memory.alloc(6).writeByteArray([0x61, 0, 0, 0, 0x62, 0]);
      const withNul = ObjC.classes.NSString.stringWithCharacters_length_(characters, 3);
      expect(decode("NSString *", withNul)).toBe("a\0b");
      expect(decode("NSString *", withNul, { maxLength: 2 })).toBe("a\0...");
    });

    it("decodes NSStrings of every class and encoding", () => {
      const long = "Grüße 🙂 ".repeat(40);
      const strings = [nsString(""), nsString("tagged"), nsString(long), ObjC.classes.NSMutableString.stringWithString_(nsString(long))];
      const texts = ["", "tagged", long, long];
      // The second time, the classes of the strings are cached.
      for (let i = 0; i < 2; i++) {
        expect(strings.map((string) => decode("NSString *", string, { maxLength: 1000 }))).toEqual(texts);
        expect(decode("NSArray *", nsArray(...strings), { maxLength: 1000 })).toEqual(texts.map((value) => ({ type: "NSString", value })));
      }
    });

    it("decodes an NSData according to byteFormat, also inside an NSDictionary", () => {
      const text = nsData([0x66, 0x72, 0x6f, 0x6f, 0x6b, 0x79]);
      const binary = nsData([0x66, 0x72, 0x00, 0xff]);
      const empty = nsData([]);
      const dictionary = ObjC.classes.NSMutableDictionary.dictionary();
      dictionary.setObject_forKey_(text, nsString("token"));

      expect(decode("NSData *", text)).toBe("frooky");
      expect(decode("NSData *", binary)).toBe("0x667200ff");
      expect(decode("NSData *", empty)).toBe("");
      expect(decode("NSData *", text, { byteFormat: "hex" })).toBe("0x66726f6f6b79");
      expect(decode("NSData *", empty, { byteFormat: "hex" })).toBe("0x");
      expect(decode("NSData *", binary, { byteFormat: "string" })).toBe("fr..");
      expect(decode("NSData *", nsData([0x01, 0x02, 0x03]), { maxLength: 2 })).toBe("0x0102...");
      expect(decode("NSDictionary *", dictionary)).toEqual({ token: { type: "NSData", value: "frooky" } });
      expect(decode("NSDictionary *", dictionary, { byteFormat: "hex" })).toEqual({ token: { type: "NSData", value: "0x66726f6f6b79" } });
    });

    it("decodes an NSNumber as a boolean, a number or, beyond 2^53, a decimal string", () => {
      expect(decode("NSNumber *", ObjC.classes.NSNumber.numberWithBool_(true))).toBe(true);
      expect(decode("NSNumber *", ObjC.classes.NSNumber.numberWithDouble_(1.5))).toBe(1.5);
      expect(decode("NSNumber *", ObjC.classes.NSNumber.numberWithLongLong_(int64("9007199254740993")))).toBe("9007199254740993");
      expect(decode("NSNumber *", ObjC.classes.NSNumber.numberWithLongLong_(-1))).toBe(-1);
    });

    it("decodes an object of a class with generics", () => {
      expect(decode("NSArray<NSString *> *", nsArray(nsString("a")))).toEqual([{ type: "NSString", value: "a" }]);
      expect(decode("NSArray<NSString *> *", nsArray(nsString("a")), { decoder: "string" })).toContain("a");
    });

    it("decodes an NSArray element by element", () => {
      expect(decode("NSArray *", nsArray(nsString("alpha"), nsNumber(1)))).toEqual([
        { type: "NSString", value: "alpha" },
        { type: "NSNumber", value: 1 },
      ]);
    });

    it("decodes at most maxItems elements", () => {
      expect(decode("NSArray *", nsArray(nsString("a"), nsString("b"), nsString("c")), { maxItems: 2 })).toEqual([
        { type: "NSString", value: "a" },
        { type: "NSString", value: "b" },
        "[truncated at 2]",
      ]);
    });

    it("doesn't say that a list or a dictionary with exactly maxItems elements is truncated", () => {
      const one = { type: "NSNumber", value: 1 };
      expect(decode("NSArray *", nsArray(nsNumber(1)), { maxItems: 1 })).toEqual([one]);
      expect(decode("NSDictionary *", nsDictionary({ one: nsNumber(1) }), { maxItems: 1 })).toEqual({ one });
    });

    it("stops at maxDepth", () => {
      expect(decode("NSArray *", nsArray(nsArray(nsString("deep"))), { maxDepth: 1 })).toEqual([{ type: "NSArray", value: MAX_DEPTH_MARKER }]);
    });

    it("decodes an NSDictionary with its keys as strings", () => {
      const dictionary = ObjC.classes.NSMutableDictionary.dictionary();
      dictionary.setObject_forKey_(nsString("admin"), nsString("user"));
      dictionary.setObject_forKey_(nsNumber(3), nsString("max"));
      expect(decode("NSDictionary *", dictionary)).toEqual({
        user: { type: "NSString", value: "admin" },
        max: { type: "NSNumber", value: 3 },
      });
    });

    it("decodes an NSURL as its absolute string and NSNull as null", () => {
      const url = ObjC.classes.NSURL.URLWithString_(nsString("https://mas.owasp.org/MASTG/"));
      expect(decode("NSURL *", url)).toBe("https://mas.owasp.org/MASTG/");
      expect(decode("id", ObjC.classes.NSNull.null())).toEqual({ type: "NSNull", value: null });
    });

    it("decodes another object as its description", () => {
      const notification = ObjC.classes.NSNotification.notificationWithName_object_(nsString("loggedIn"), NULL);
      expect(decode("NSNotification *", notification)).toBe(notification.description().toString());
    });

    it("decodes nil as null", () => {
      expect(decode("NSString *", NULL)).toBeNull();
      expect(decode("id", NULL)).toBeNull();
    });

    it("decodes an NSNumber by its objCType: a char, a short, a float, an unsigned 64-bit integer, NaN and infinity", () => {
      const NSNumber = ObjC.classes.NSNumber;
      expect(decode("NSNumber *", NSNumber.numberWithBool_(false))).toBe(false);
      expect(decode("NSNumber *", NSNumber.numberWithChar_(-5))).toBe(-5);
      expect(decode("NSNumber *", NSNumber.numberWithShort_(-300))).toBe(-300);
      expect(decode("NSNumber *", NSNumber.numberWithFloat_(2.5))).toBe(2.5);
      expect(decode("NSNumber *", NSNumber.numberWithUnsignedLongLong_(uint64("18446744073709551615")))).toBe("18446744073709551615");
      expect(decode("NSNumber *", NSNumber.numberWithDouble_(NaN))).toBe("nan");
      expect(decode("NSNumber *", NSNumber.numberWithDouble_(Infinity))).toBe("inf");
    });

    it("decodes an NSDecimalNumber as its decimal string, with the digits a double can't hold", () => {
      const decimal = ObjC.classes.NSDecimalNumber.decimalNumberWithString_(nsString("3.141592653589793238462643383"));

      expect(decode("NSDecimalNumber *", decimal)).toBe("3.141592653589793238462643383");
      expect(decode("id", decimal)).toEqual({ type: "NSDecimalNumber", value: "3.141592653589793238462643383" });
      expect(decode("NSDecimalNumber *", ObjC.classes.NSDecimalNumber.notANumber())).toBe("NaN");
    });

    it("decodes an NSSet and an NSOrderedSet element by element, at most maxItems", () => {
      const set = ObjC.classes.NSSet.setWithArray_(nsArray(nsNumber(1), nsNumber(2), nsNumber(3)));
      const ordered = ObjC.classes.NSOrderedSet.orderedSetWithArray_(nsArray(nsString("a"), nsString("b")));

      const elements = decode("NSSet *", set) as { type: string; value: number }[];
      expect(elements.map((element) => element.value).sort((a, b) => a - b)).toEqual([1, 2, 3]);
      expect(decode("NSSet *", set, { maxItems: 2 })).toHaveLength(3);
      expect(decode("NSSet *", set, { maxItems: 3 })).toHaveLength(3);
      expect((decode("NSSet *", set, { maxItems: 2 }) as unknown[])[2]).toBe("[truncated at 2]");
      expect(decode("NSSet *", set, { maxDepth: 0 })).toBe(MAX_DEPTH_MARKER);
      expect(decode("id", ordered)).toEqual({
        type: "NSOrderedSet",
        value: [
          { type: "NSString", value: "a" },
          { type: "NSString", value: "b" },
        ],
      });
    });

    it("decodes at most maxItems entries of an NSDictionary", () => {
      const dictionary = ObjC.classes.NSMutableDictionary.dictionary();
      dictionary.setObject_forKey_(nsNumber(1), nsString("one"));
      dictionary.setObject_forKey_(nsNumber(2), nsString("two"));

      const entries = decode("NSDictionary *", dictionary, { maxItems: 1 }) as Record<string, unknown>;

      expect(Object.keys(entries)).toHaveLength(2);
      expect(entries["..."]).toBe("[truncated at 1]");
    });

    it("names an object of a private subclass by its public class, and cuts its description at maxLength", () => {
      const uuid = ObjC.classes.NSUUID.alloc().initWithUUIDString_(nsString("E621E1F8-C36C-495A-93FC-0C247A3E6E5F"));

      expect(uuid.$className).not.toBe("NSUUID");
      expect(decode("id", uuid)).toEqual({ type: "NSUUID", value: String(uuid) });
      expect(decode("NSUUID *", uuid, { maxLength: 4 })).toBe(`${String(uuid).slice(0, 4)}...`);
    });

    it("decodes an NSDate as ISO 8601 in UTC, as a Date of Java or Swift", () => {
      const date = ObjC.classes.NSDate.dateWithTimeIntervalSince1970_(1.5);

      expect(decode("NSDate *", date)).toBe("1970-01-01T00:00:01.500Z");
      expect(decode("NSDate *", ObjC.classes.NSDate.dateWithTimeIntervalSinceReferenceDate_(820000000.002))).toBe("2026-12-26T17:46:40.002Z");
      expect(decode("NSDate *", ObjC.classes.NSDate.dateWithTimeIntervalSinceReferenceDate_(1e300))).toBe("1e+300");
    });

    it("names the class of an object if it isn't the declared one", () => {
      const array = nsArray();
      const data = nsData([0x68, 0x69]);

      expect(["NSObject *", "NSObject<NSCopying> *", "id<NSCopying>"].map((type) => decode(type, data))).toEqual(
        Array(3).fill({ type: "NSData", value: "hi" }),
      );
      expect(["NSData *", "const NSData *"].map((type) => decode(type, data))).toEqual(["hi", "hi"]);
      expect(["NSArray *", "NSArray<NSString *> *", "NSMutableArray *"].map((type) => decode(type, array))).toEqual([[], [], []]);
      expect(decode("NSValue *", nsNumber(1))).toEqual({ type: "NSNumber", value: 1 });
    });

    it("names an observed object by its own class, not by the one that the runtime creates for it", () => {
      const observed = ObjC.classes.NSObject.new();
      const observer = ObjC.classes.NSObject.new();
      const key = nsString("description");
      observed.addObserver_forKeyPath_options_context_(observer, key, 0, NULL);
      try {
        expect(observed.$className).toBe("NSKVONotifying_NSObject");
        expect(String(decode("id", observed, { decoder: "objectId" }))).not.toContain("NSKVONotifying");
      } finally {
        observed.removeObserver_forKeyPath_(observer, key);
      }
    });

    it("decodes a class passed as id as its name", () => {
      const string = nsString("abc");
      expect(decode("id", string)).toEqual({ type: "NSString", value: "abc" });
      for (const cls of [ObjC.classes.NSString, string.$class]) expect(decode("id", cls)).toEqual({ type: "Class", value: cls.$className });
    });
  });

  describe("types of the hook file", () => {
    const token = () => nsData([0x66, 0x72, 0x6f, 0x6f, 0x6b, 0x79]);

    it("decide how every object of a class or a subclass is shown, also inside other objects", () => {
      const types: InputTypes = { NSData: { decoder: "hex" } };

      expect(decode("NSData *", token(), { types })).toBe("0x66726f6f6b79");
      expect(decode("id", token(), { types })).toEqual({ type: "NSData", value: "0x66726f6f6b79" });
      expect(decode("NSDictionary *", nsDictionary({ token: token() }), { types })).toEqual({ token: { type: "NSData", value: "0x66726f6f6b79" } });
      expect(decode("NSData *", token(), { types, decoder: "string" })).toBe("frooky");
      const dictionary = nsDictionary({ token: token() });
      expect(decoderFor("NSDictionary *", { types: { NSDictionary: { objectId: true } } }).decode(dictionary.handle)).toEqual({
        ...{ type: "NSDictionary *", value: { token: { type: "NSData", value: "frooky" } }, objectId: String(dictionary.handle) },
      });
    });

    it("win over what frooky knows about a class, for each setting on its own", () => {
      const decimal = ObjC.classes.NSDecimalNumber.decimalNumberWithString_(nsString("3.141592653589793238462643383"));

      expect(decode("NSDecimalNumber *", decimal, { types: { NSNumber: { maxLength: 4 } } })).toBe("3.14...");
      expect(decode("NSDecimalNumber *", decimal, { types: { NSNumber: { decoder: "hex" } } })).toBe("0x400921fb54442d18");
    });

    it("follow the class of the object, not the one that is declared for it", () => {
      const types: InputTypes = { NSData: { decoder: "hex" }, NSMutableData: { decoder: "string" } };
      expect(decode("NSData *", token().mutableCopy(), { types })).toBe("frooky");
      expect(decode("NSData *", token(), { types })).toBe("0x66726f6f6b79");
    });

    it("don't change the keys of a dictionary, which are names", () => {
      const types: InputTypes = { NSString: { decoder: "hex" } };
      expect(decode("NSDictionary *", nsDictionary({ user: nsString("hi") }), { types })).toEqual({ user: { type: "NSString", value: "0x6869" } });
    });

    it("also apply to the C values", () => {
      expect(decode("int", ptr(10), { types: { int: { decoder: "hex" } } })).toBe("0xa");
      const types: InputTypes = { GLenum: ["unsigned int", { decoder: { constant: { GL_LINES: 1 } } }] };
      expect(decode("GLenum", ptr(1), { types })).toBe("GL_LINES");
    });
  });

  it("shows a key of a dictionary that is no text by its class and id", () => {
    const dictionary = ObjC.classes.NSMutableDictionary.dictionary();
    dictionary.setObject_forKey_(nsNumber(1), nsArray(nsString("a")));
    for (const maxDepth of [1, 10]) {
      expect(Object.keys(decode("NSDictionary *", dictionary, { maxDepth }) as object)[0]).toMatch(/^NSArray@0x[0-9a-f]+$/);
    }
  });

  describe("pointers to objects", () => {
    it("decodes the object an out parameter points to, and an empty one as null", () => {
      const out = Memory.alloc(Process.pointerSize);
      expect(decode("NSString **", out)).toBeNull();
      out.writePointer(nsString("written").handle);
      expect(decode("NSString **", out)).toEqual({ type: "NSString", value: "written" });
      expect(decode("NSString **", out, { decoder: "hex" })).toBe("0x7772697474656e");
    });

    it("decodes a value of Core Foundation and a pointer to one as in a native hook", () => {
      const out = Memory.alloc(Process.pointerSize);
      expect([decode("CFStringRef", nsString("frooky")), decode("CFStringRef", NULL), decode("CFErrorRef *", out)]).toEqual(["frooky", null, null]);
      expect(decode("CFTypeRef", nsString("frooky"))).toEqual({ type: "NSString", value: "frooky" });
      expect(decode("CFStringRef *", out.writePointer(nsString("written").handle))).toBe("written");
      expect(decode("CFStringRef", nsString("hi"), { decoder: "hex" })).toBe("0x6869");
    });

    it("decodes a C array of objects", () => {
      const objects = Memory.alloc(2 * Process.pointerSize);
      objects.writePointer(nsString("a").handle).add(Process.pointerSize).writePointer(nsNumber(1).handle);
      expect(decode("const id *", objects, { slice: { length: 2 } })).toEqual([
        { type: "NSString", value: "a" },
        { type: "NSNumber", value: 1 },
      ]);
    });
  });

  describe("decoder:", () => {
    it("hex decodes the UTF-8 bytes of an NSString", () => {
      expect(decode("NSString *", nsString("frooky"), { decoder: "hex" })).toBe("0x66726f6f6b79");
    });

    it("base64 decodes an NSString", () => {
      expect(decode("NSString *", nsString("ZnJvb2t5"), { decoder: "base64" })).toBe("frooky");
    });

    it("string decodes an NSData as UTF-8 text and any other object as its description", () => {
      const bytes = Memory.allocUtf8String("frooky");
      const data = ObjC.classes.NSData.dataWithBytes_length_(bytes, 6);
      expect(decode("NSData *", data, { decoder: "string" })).toBe("frooky");
      expect(decode("NSNumber *", nsNumber(42), { decoder: "string" })).toBe("42");
      const booleans = [true, false].map((value) => ObjC.classes.NSNumber.numberWithBool_(value));
      expect(booleans.map((value) => decode("NSNumber *", value, { decoder: "string" }))).toEqual(["true", "false"]);
    });

    it("hex decodes at most maxLength bytes", () => {
      expect(decode("NSString *", nsString("frooky"), { decoder: "hex", maxLength: 3 })).toBe("0x66726f...");
      expect(decode("NSString *", nsString("a🙂b"), { decoder: "hex", maxLength: 2 })).toBe("0x61...");
      expect(decode("NSData *", nsData([0x01, 0x02, 0x03]), { decoder: "hex", maxLength: 2 })).toBe("0x0102...");
      expect(decode("NSString *", NULL, { decoder: "hex" })).toBeNull();
    });

    it("hex decodes the bits of an NSNumber at the size of its type", () => {
      const { NSNumber } = ObjC.classes;
      const numbers = [
        nsNumber(42),
        nsNumber(-1),
        NSNumber.numberWithChar_(-1),
        NSNumber.numberWithLongLong_(int64(-2)),
        NSNumber.numberWithBool_(true),
      ];
      expect(numbers.map((number) => decode("NSNumber *", number, { decoder: "hex" }))).toEqual([
        "0x2a",
        "0xffffffff",
        "0xff",
        "0xfffffffffffffffe",
        "0x1",
      ]);
      expect(decode("NSNumber *", NSNumber.numberWithFloat_(1.5), { decoder: "hex" })).toBe("0x3fc00000");
      expect(decode("NSNumber *", NSNumber.numberWithDouble_(1.5), { decoder: "hex" })).toBe("0x3ff8000000000000");
    });

    it("constant and bitmask decode an NSNumber as the names of its value", () => {
      expect(decode("NSNumber *", nsNumber(2), { decoder: { constant: { ONE: 1, TWO: 2 } } })).toBe("TWO");
      expect(decode("NSNumber *", nsNumber(3), { decoder: { bitmask: { READ: 1, WRITE: 2 } } })).toEqual(["READ", "WRITE"]);
    });

    it("applies to the elements of an array and to the values of a dictionary", () => {
      expect(decode("NSArray *", nsArray(nsString("hi"), nsNumber(10)), { decoder: "hex" })).toEqual([
        { type: "NSString", value: "0x6869" },
        { type: "NSNumber", value: "0xa" },
      ]);
      expect(decode("NSDictionary *", nsDictionary({ token: nsData([1, 2]) }), { decoder: "hex" })).toEqual({
        token: { type: "NSData", value: "0x0102" },
      });
      expect(warnings()).toEqual([]);
    });

    it("constant, bitmask and fd take the size of an NSNumber, and none that is no integer", () => {
      const warn = spyOn(logger, "warn");
      const { NSNumber } = ObjC.classes;
      const constant = { NONE: 0, TWO: 2, MINUS: -1 };
      try {
        const named = (number: ObjC.Object) => decode("NSNumber *", number, { decoder: { constant } });
        expect(named(NSNumber.numberWithInt_(-1))).toBe("MINUS");
        expect(named(NSNumber.numberWithUnsignedInt_(0xffffffff))).toBe(0xffffffff);
        expect(named(NSNumber.numberWithLongLong_(int64(String(2 ** 32 + 2))))).toBe(2 ** 32 + 2);
        expect(warn).not.toHaveBeenCalled();

        const choices: DecoderChoice[] = [{ constant }, { bitmask: { ONE: 1 } }, "fd"];
        expect(choices.map((decoder) => decode("NSNumber *", NSNumber.numberWithDouble_(1.5), { decoder }))).toEqual([1.5, 1.5, 1.5]);
        expect(warn).toHaveBeenCalledTimes(3);
      } finally {
        warn.mockRestore();
      }
    });

    it("base64 doesn't take the description of an object, a class or a selector", () => {
      const warn = spyOn(logger, "warn");
      try {
        expect(decode("Class", ObjC.classes.NSString, { decoder: "base64" })).toBe("NSString");
        expect(decode("SEL", ObjC.selector("description"), { decoder: "base64" })).toBe("description");
        expect(decode("NSArray *", nsArray(nsString("aGk=")), { decoder: "base64" })).toEqual([{ type: "NSString", value: "hi" }]);
        expect(warn).toHaveBeenCalledTimes(2);
      } finally {
        warn.mockRestore();
      }
    });

    it("base64 decodes the text in an NSData, binary bytes as hex", () => {
      const text = (value: string) => nsData(Array.from(value, (c) => c.charCodeAt(0)));
      expect(decode("NSData *", text("ZnJvb2t5"), { decoder: "base64" })).toBe("frooky");
      expect(decode("NSString *", nsString("AP8="), { decoder: "base64" })).toBe("0x00ff");
      expect(decode("NSString *", NULL, { decoder: "base64" })).toBeNull();
    });

    it("string decodes at most maxLength bytes of an NSData, without a cut UTF-8 character", () => {
      expect(decode("NSData *", nsData([0x66, 0x72, 0x6f, 0x6f]), { decoder: "string", maxLength: 3 })).toBe("fro...");
      expect(decode("NSData *", nsData([0x61, 0xc3, 0xa9]), { decoder: "string", maxLength: 2 })).toBe("a...");
      expect(decode("NSData *", NULL, { decoder: "string" })).toBeNull();
    });

    it("objectId decodes an object as its class, with its address as objectId", () => {
      const dictionary = ObjC.classes.NSMutableDictionary.dictionary();
      const request = ObjC.classes.NSMutableURLRequest.alloc().init();
      const decoded = (type: string, object: ObjC.Object) => decoderFor(type, { decoder: "objectId" }).decode(object.handle);

      expect(decoded("NSDictionary *", dictionary)).toEqual({
        type: "NSDictionary *",
        value: "NSDictionary",
        objectId: String(dictionary.handle),
      });
      expect(decoded("id", request)).toEqual({ type: "id", value: "NSMutableURLRequest", objectId: String(request.handle) });
      expect(decoded("id", ObjC.classes.NSString)).toEqual({
        type: "id",
        value: "NSString",
        objectId: String(ObjC.classes.NSString.handle),
      });
    });

    it("adds the address of an object as its objectId, whatever its decoder shows", () => {
      const data = nsData([0x66, 0x72, 0x6f, 0x6f, 0x6b, 0x79]);
      const objectId = String(data.handle);

      expect(decoderFor("NSData *", { objectId: true, decoder: "hex" }).decode(data.handle)).toMatchObject({ value: "0x66726f6f6b79", objectId });
      expect(decoderFor("id", { objectId: true }).decode(data.handle)).toEqual({ type: "id", value: { type: "NSData", value: "frooky" }, objectId });
      // It has no address.
      expect(decoderFor("NSString *", { objectId: true }).decode(nsString("tagged").handle)).toEqual({ type: "NSString *", value: "tagged" });
      expect(decoderFor("int", { objectId: true }).decode(ptr(7))).toEqual({ type: "int", value: 7 });
      expect(warnings()).toEqual([
        "NSString * has no 'objectId': Error: its value is in the pointer itself, so it has no address",
        "int has no 'objectId': it is no object",
      ]);
    });

    it("objectId decodes a value that is held in the pointer itself as without a decoder, with a warning, and nil as null", () => {
      const decoded = (type: string, value: NativePointer) => decoderFor(type, { decoder: "objectId" }).decode(value);

      expect(decoded("NSString *", nsString("tagged").handle)).toEqual({ type: "NSString *", value: "tagged" });
      expect(decoded("id", nsNumber(42).handle)).toEqual({ type: "id", value: { type: "NSNumber", value: 42 } });
      expect(decoded("id", NULL)).toEqual({ type: "id", value: null });
      expect(warnings()).toEqual([
        "Decoder 'objectId' failed on NSString *: Error: its value is in the pointer itself, so it has no address",
        "Decoder 'objectId' failed on NSNumber in id: Error: its value is in the pointer itself, so it has no address",
      ]);
    });

    it("is left out with a warning if it doesn't fit the value", () => {
      const url = ObjC.classes.NSURL.URLWithString_(nsString("https://owasp.org/"));

      expect(decode("NSURL *", url, { decoder: "hex", name: "link" })).toBe("https://owasp.org/");
      expect(decode("SEL", ObjC.selector("description"), { decoder: "hex" })).toBe("description");
      expect(decode("NSDictionary *", nsDictionary({ link: url }), { decoder: "hex", name: "info" })).toEqual({
        link: { type: "NSURL", value: "https://owasp.org/" },
      });
      expect(warnings()).toEqual([
        "Decoder 'hex' doesn't fit NSURL * 'link'",
        "Decoder 'hex' doesn't fit SEL",
        "Decoder 'hex' doesn't fit NSURL in NSDictionary * 'info'",
      ]);
    });
  });

  describe("other types", () => {
    it("decodes C types with the native decoders", () => {
      expect(decode("BOOL", ptr(1))).toBe(true);
      expect(decode("NSInteger", ptr(2147483647))).toBe(2147483647);
      expect(decode("nullable const char *", Memory.allocUtf8String("frooky"))).toBe("frooky");
      expect(decode("BOOL", ptr(1), { decoder: { constant: { NO: 0, YES: 1 } } })).toBe("YES");
    });

    it("outputs a C value under its Foundation name, not its C type", () => {
      const bool = decoderFor("BOOL").decode(ptr(1));
      expect([bool.type, bool.value]).toEqual(["BOOL", true]);
      const integer = decoderFor("NSInteger").decode(ptr(7));
      expect([integer.type, integer.value]).toEqual(["NSInteger", 7]);
    });

    it("decodes a selector and a class as their names", () => {
      expect(decode("SEL", ObjC.selector("setObject:forKey:"))).toBe("setObject:forKey:");
      expect(decode("Class", ObjC.classes.NSString)).toBe("NSString");
      expect([decode("SEL", NULL), decode("Class", NULL)]).toEqual([null, null]);
    });

    it("shows a block as its address", () => {
      const block = new ObjC.Block({ retType: "void", argTypes: [], implementation: () => {} });
      expect(decode("block", block.handle)).toBe(block.handle.toString());
    });

    it("doesn't decode a value by value whose place it doesn't know", () => {
      expect(decode("union Value", ptr(0))).toBe("[union Value not decoded]");
      expect(decode("struct CGRect", ptr(0), { decoder: "hex" })).toBe("[struct CGRect not decoded]");
    });
  });

  describe("structs by value", () => {
    const CG_RECT = "{CGRect={CGPoint=dd}{CGSize=dd}}";
    const doubles = (...values: number[]): NativePointer => {
      const memory = Memory.alloc(values.length * 8);
      values.forEach((value, i) => memory.add(i * 8).writeDouble(value));
      return memory;
    };
    const rect = doubles(1, 2, 3, 4);

    it("decodes a struct that frooky knows by the names of its fields", () => {
      const value = { origin: { x: 1, y: 2 }, size: { width: 3, height: 4 } };
      expect([decode("struct CGRect", rect, { encoding: CG_RECT }), decode("CGRect", rect, { encoding: CG_RECT })]).toEqual([value, value]);
      const range = Memory.alloc(16);
      range.writeU64(7).add(8).writeU64(5);
      expect(decode("struct _NSRange", range, { encoding: "{_NSRange=QQ}" })).toEqual({ location: 7, length: 5 });
      expect(decode("struct CGRect", rect, { encoding: CG_RECT, maxDepth: 1 })).toEqual({ origin: MAX_DEPTH_MARKER, size: MAX_DEPTH_MARKER });
    });

    it("decodes any other struct as the list of its values, also with structs and arrays in it", () => {
      expect(decode("struct Pair", doubles(1, 2.5), { encoding: "{Pair=dd}" })).toEqual([1, 2.5]);
      expect(decode("struct Outer", doubles(1, 2, 3, 4), { encoding: "{Outer={?=d}{?=dd}d}" })).toEqual([[1], [2, 3], 4]);
      expect(decode("struct Outer", doubles(1, 2, 3), { encoding: "{Outer={?={?=d}{?=d}}{?={?=d}}}" })).toEqual([[[1], [2]], [[3]]]);
      expect(decode("struct Named", doubles(1, 2, 3), { encoding: "{Named={CGPoint=dd}[1d]}" })).toEqual([{ x: 1, y: 2 }, [3]]);
      const holder = Memory.alloc(16);
      holder.writePointer(nsString("text").handle).add(8).writeInt(-1);
      expect(decode("struct Holder", holder, { encoding: "{Holder=@i}" })).toEqual([{ type: "NSString", value: "text" }, -1]);
    });

    it("aren't decoded like another value whose type has the same name, but is no struct", () => {
      const settings = normalizeValueSettings({}, DEFAULT_BASE_DECODER_SETTINGS);
      const decoded = (value: NativePointer, structLayout?: StructLayout) =>
        new ObjcDecoderResolver({ type: "Mode", settings, structLayout }).resolveDecoder().decode(value).value;

      expect(decoded(ptr(1))).toBe("0x1");
      expect(decoded(doubles(1, 2.5), layoutFromEncoding("{Mode=dd}") as StructLayout)).toEqual([1, 2.5]);
      expect(decoded(ptr(2))).toBe("0x2");
    });

    it("takes the decoders and the types of the hook file", () => {
      expect(decode("struct CGRect", rect, { encoding: CG_RECT, decoder: { fields: [["origin", { decoder: "hex" }]] } })).toEqual({
        origin: "0x000000000000f03f0000000000000040",
      });
      expect(decode("struct Pair", doubles(1, 2.5), { encoding: "{Pair=dd}", decoder: "hex" })).toBe("0x000000000000f03f0000000000000440");
      const types: InputTypes = {
        CGPoint: { decoder: { fields: ["y"] } },
        "struct Pair": {
          fields: [
            ["double", "left"],
            ["double", "right"],
          ],
        },
      };
      expect(decode("struct CGRect", rect, { encoding: CG_RECT, types })).toMatchObject({ origin: { y: 2 } });
      expect(decode("struct Pair", doubles(1, 2.5), { encoding: "{Pair=dd}", types })).toEqual({ left: 1, right: 2.5 });
    });
  });
});
