import ObjC from "frida-objc-bridge";
import { hasClass, infoOfClass, shownName } from "./objcClassInfo";

describe("hasClass()", () => {
  const { NSObject, NSString } = ObjC.classes;

  it("tells the objects of every class and the classes themselves from other memory, also when asked again", () => {
    const swiftObject = ObjC.classes["MASTestApp.MastgBox"].alloc();
    const objects = [NSObject.alloc().init(), NSString.stringWithUTF8String_(Memory.allocUtf8String("a")), swiftObject, NSObject, swiftObject.$class];
    // Zeros, a text, an address of no class and one that can't be read.
    const others = [
      Memory.alloc(64),
      Memory.allocUtf8String("no object at all, only text"),
      Memory.alloc(64).writePointer(Memory.alloc(64)),
      ptr(0x10),
    ];
    const ask = () => [...objects.map(({ handle }) => hasClass(handle)), ...others.map(hasClass)];

    expect([ask(), ask()]).toEqual(Array(2).fill([...objects.map(() => true), ...others.map(() => false)]));
  });

  it("doesn't remember memory without an object, as an object can be there later", () => {
    const memory = Memory.alloc(64);
    expect(hasClass(memory)).toBe(false);

    memory.writePointer(NSObject.handle);

    expect(hasClass(memory)).toBe(true);
  });
});

describe("shownName()", () => {
  const nameOf = (objcClass: ObjC.Object) => shownName(infoOfClass(objcClass.handle));

  it("is the name that the app gives its class, also one like those of private classes", () => {
    const names = [`_FrookySession${Date.now()}`, `_FrookyAdminSession${Date.now()}`];
    const session = ObjC.registerClass({ name: names[0], super: ObjC.classes.NSObject });
    const adminSession = ObjC.registerClass({ name: names[1], super: session });

    expect([session, adminSession].map(nameOf)).toEqual(names);
  });

  it("is the same for a class of the app while one of its objects is observed", () => {
    const name = `_FrookyObserved${Date.now()}`;
    const observed = ObjC.registerClass({ name: `NSKVONotifying_${name}`, super: ObjC.registerClass({ name, super: ObjC.classes.NSObject }) });

    expect(nameOf(observed)).toBe(name);
  });

  it("is the public class for a private one of iOS, also for one that iOS creates at runtime", () => {
    // Not a class that the registry names, e.g. NSString.
    const { __NSCFTimer } = ObjC.classes;
    const createdAtRuntime = ObjC.registerClass({ name: `_FrookyOfIos${Date.now()}`, super: __NSCFTimer });

    expect([__NSCFTimer, createdAtRuntime].map(nameOf)).toEqual(["NSTimer", "NSTimer"]);
  });
});
