import ObjC from "frida-objc-bridge";
import { isAbstractClass } from "./objcAbstractClasses";
import { classNamed } from "./objcClasses";

const isAbstract = (name: string): boolean => isAbstractClass(classNamed(name)!);
const text = (value: string): ObjC.Object => ObjC.classes.NSString.stringWithString_(value);

// How an app gets an object of the class.
const OBJECTS: Record<string, () => ObjC.Object> = {
  NSArray: () => ObjC.classes.NSArray.arrayWithObject_(text("a")),
  NSData: () => ObjC.classes.NSData.dataWithBytes_length_(Memory.alloc(64), 64),
  NSDate: () => ObjC.classes.NSDate.date(),
  NSDictionary: () => ObjC.classes.NSDictionary.dictionaryWithObject_forKey_(text("a"), text("b")),
  NSFileHandle: () => ObjC.classes.NSFileHandle.fileHandleWithNullDevice(),
  NSInputStream: () => ObjC.classes.NSInputStream.inputStreamWithFileAtPath_(text("/dev/null")),
  NSMutableArray: () => ObjC.classes.NSMutableArray.array(),
  NSMutableDictionary: () => ObjC.classes.NSMutableDictionary.dictionary(),
  NSNumber: () => ObjC.classes.NSNumber.numberWithInt_(1),
  NSProcessInfo: () => ObjC.classes.NSProcessInfo.processInfo(),
  NSString: () => ObjC.classes.NSString.stringWithString_(text("a")),
  NSURLComponents: () => ObjC.classes.NSURLComponents.componentsWithString_(text("https://example.org")),
  NSUUID: () => ObjC.classes.NSUUID.UUID(),
  UIColor: () => ObjC.classes.UIColor.colorWithRed_green_blue_alpha_(0.1, 0.2, 0.3, 1),
};

describe("isAbstractClass", () => {
  for (const [name, create] of Object.entries(OBJECTS)) {
    it(`is true for ${name}, whose objects are of a private subclass`, () => {
      const object = create();

      expect([object.$className === name, Boolean(object.isKindOfClass_(ObjC.classes[name])), isAbstract(name)]).toEqual([false, true, true]);
    });
  }

  it("is false for a class without its own alloc", () => {
    const names = ["NSObject", "NSProxy", "NSUserDefaults", "NSURLRequest", "NSFileManager", "UIView", "UIViewController"];

    expect(names.filter(isAbstract)).toEqual([]);
  });

  it("creates no object, which ends the app for some classes", () => {
    expect(() => isAbstract("NSJSONSerialization")).not.toThrow();
  });

  it("is false for a class of the app", () => {
    const Singleton = ObjC.registerClass({
      name: "FrookySingletonTest",
      methods: { "+ allocWithZone:": { retType: "pointer", argTypes: ["pointer"], implementation: () => NULL } },
    });

    expect(isAbstractClass(Singleton.handle)).toBe(false);
  });
});
