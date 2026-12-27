import ObjC from "frida-objc-bridge";
import Swift from "frida-swift-bridge";
import { metadataOf } from "frida-swift-bridge/abi";
import type { ObjcHook } from "../../hook/objcHook";
import { ObjcSwizzler, swizzleCallTypes } from "../../hook/objcSwizzle";
import { hasAppCode, isAppClass } from "./objcAppCode";

describe("isAppClass()", () => {
  it("is true for a class that was created at runtime, but not for a generic one of iOS that was, e.g. the array of a Swift type", () => {
    const { NSArray } = ObjC.classes;
    const subclass = ObjC.registerClass({ name: "FrookyAppClassTest", super: NSArray });
    const swiftArray = metadataOf(Swift.type("Swift._ContiguousArrayStorage<Foundation.URL>")!).handle;

    expect([NSArray.handle, subclass.handle, swiftArray].map(isAppClass)).toEqual([false, true, false]);
  });
});

describe("hasAppCode()", () => {
  const { UITextField } = ObjC.classes;

  it("knows a method that the app has in a subclass, and one that it has replaced", () => {
    const subclass = ObjC.registerClass({
      name: "FrookyAppCodeTest",
      super: UITextField,
      methods: { "- text": { retType: "object", argTypes: [], implementation: () => NULL as any } },
    });

    expect([UITextField, subclass].map(({ handle }) => hasAppCode(handle, ["placeholder", "text"]))).toEqual([false, true]);
  });

  it("looks at the implementation behind the swizzle of a hook", async () => {
    const swizzler = new ObjcSwizzler(50);
    const { handle, implementation } = UITextField["- text"];
    const hook = {
      ...{ hook: {} as ObjcHook, needsStackTrace: false, maxStackFrames: 0, unwindHandler: { ended: () => {} } },
      ...{ enterSwizzled: () => undefined, leaveSwizzled: () => {} },
    };
    swizzler.add(handle, implementation, swizzleCallTypes({ encodedArgTypes: [], encodedReturnType: "id" })!, hook);
    try {
      expect(ObjC.api.method_getImplementation(handle)).not.toEqual(implementation);
      expect(hasAppCode(UITextField.handle, ["text"])).toBe(false);
    } finally {
      expect(await swizzler.restoreAll(5000)).toBe(true);
    }
  });
});
