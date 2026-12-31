import ObjC from "frida-objc-bridge";
import type { SubclassIndex } from "./objcSubclasses";
import { buildSubclassIndex } from "./objcSubclasses";
import { cModuleUnavailableReason } from "../../shared/gum/cModule";

const canCompileCModule = cModuleUnavailableReason() === undefined;
const itWithCModule = canCompileCModule ? it : it.skip;

function classCount(): number {
  return ObjC.api.objc_getClassList(NULL, 0);
}

function sortedAddresses(classes: NativePointer[]): string[] {
  return classes.map((objcClass) => objcClass.toString()).sort();
}

describe("buildSubclassIndex()", () => {
  for (const inJs of [false, true]) {
    (inJs || canCompileCModule ? it : it.skip)(`lists each subclass once and after its superclass ${inJs ? "in JS" : "in native code"}`, () => {
      const base: NativePointer = ObjC.classes.UIResponder.handle;

      const subclasses = buildSubclassIndex(classCount(), inJs)(base);

      expect(subclasses.length).toBeGreaterThan(100);
      const seen = new Set([base.toString()]);
      const misplaced: string[] = [];
      for (const subclass of subclasses) {
        const superclass: NativePointer = ObjC.api.class_getSuperclass(subclass);
        if (seen.has(subclass.toString()) || !seen.has(superclass.toString())) misplaced.push(ObjC.api.class_getName(subclass).readUtf8String());
        seen.add(subclass.toString());
      }
      expect(misplaced).toEqual([]);
      expect(seen.has(ObjC.classes.UIButton.handle.toString())).toBe(true);
    });
  }

  itWithCModule("finds the same subclasses in native code as in JS", () => {
    let [count, inNativeCode, inJs]: [number, SubclassIndex?, SubclassIndex?] = [0];
    // Another thread can register a class meanwhile, e.g. of a framework that was just loaded.
    while (count !== classCount()) {
      count = classCount();
      inNativeCode = buildSubclassIndex(count);
      inJs = buildSubclassIndex(count, true);
    }

    const subclassCounts: Record<string, number> = {};
    for (const name of ["NSObject", "UIResponder", "NSData", "NSString", "NSMutableString", "NSProxy"]) {
      const base: NativePointer = ObjC.classes[name].handle;
      const subclasses = sortedAddresses(inNativeCode!(base));
      subclassCounts[name] = subclasses.length;
      expect(sortedAddresses(inJs!(base))).toEqual(subclasses);
    }
    // A class with most of the others below it, one with a deep tree and one with a handful.
    expect(subclassCounts.NSObject).toBeGreaterThan(count / 2);
    expect(subclassCounts.UIResponder).toBeGreaterThan(100);
    expect(subclassCounts.NSMutableString).toBeGreaterThan(0);
  });
});
