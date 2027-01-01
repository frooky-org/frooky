import ObjC from "frida-objc-bridge";
import { hasClass } from "./objcClassInfo";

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
