import ObjC from "frida-objc-bridge";
import { nameOfClass } from "./decoders/helpers/objcClassInfo";
import { MethodFinder } from "./objcClassMethods";

const suffix = Date.now();
// The bridge deletes a registered class once nothing refers to it any more.
const registered: ObjC.Object[] = [];
const register = (name: string, methods: Record<string, ObjC.MethodSpec<any>>): ObjC.Object => {
  const objcClass = ObjC.registerClass({ name: `Frooky${name}${suffix}`, methods });
  registered.push(objcClass);
  return objcClass;
};

describe("MethodFinder", () => {
  it("finds the methods that the runtime finds, and the class that has each", () => {
    const { UIButton } = ObjC.classes;
    const runtimeMethod = (name: string): NativePointer => {
      const { class_getInstanceMethod, object_getClass } = ObjC.api;
      return class_getInstanceMethod(name[0] === "+" ? object_getClass(UIButton.handle) : UIButton.handle, ObjC.selector(name.slice(2)));
    };

    const found = ["- setTitle:forState:", "- setHidden:", "- hash", "+ buttonWithType:", "+ alloc"].map((name) => {
      const { method, holder, isOwn } = new MethodFinder(name).find(UIButton.handle)!;
      expect(method.toString()).toBe(runtimeMethod(name).toString());
      return [name, nameOfClass(holder), isOwn];
    });

    expect(found).toEqual([
      ["- setTitle:forState:", "UIButton", true],
      ["- setHidden:", "UIView", false],
      ["- hash", "NSObject", false],
      ["+ buttonWithType:", "UIButton", true],
      ["+ alloc", "NSObject", false],
    ]);
  });

  it("only sends a message to a class that has no such method if it may ask it, which then can add the method", () => {
    const messages: string[] = [];
    const Lazy = register("LazyAccount", {
      "+ initialize": { retType: "void", argTypes: [], implementation: () => void messages.push("initialize") },
      // As Core Data adds the accessors of a property.
      "+ resolveInstanceMethod:": {
        retType: "bool",
        argTypes: ["pointer"],
        implementation(this: { self: ObjC.Object }, selector: NativePointer) {
          const name = ObjC.selectorAsString(selector);
          messages.push(name);
          if (name !== "token") return 0;
          const description = ObjC.classes.NSObject["- description"];
          return ObjC.api.class_addMethod(this.self.handle, selector, description.implementation, Memory.allocUtf8String(description.types));
        },
      },
    });
    const finder = new MethodFinder("- token");

    expect(finder.find(Lazy.handle)).toBeUndefined();
    expect(messages).toEqual([]);
    expect(finder.findOrAsk(Lazy.handle)?.isOwn).toBe(true);
    expect(messages).toEqual(["initialize", "token"]);
    expect(new MethodFinder("- missing").findOrAsk(Lazy.handle)).toBeUndefined();
  });
});
