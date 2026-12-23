import ObjC from "frida-objc-bridge";
import { loadedObjcClassNames, objcClassNamesInModules } from "./objcClasses";

const RUNTIME_CLASS_NAME = "FrookyObjcClassesTestRuntime";
const RuntimeClass: ObjC.Object = ObjC.classes[RUNTIME_CLASS_NAME] ?? ObjC.registerClass({ name: RUNTIME_CLASS_NAME });

describe("objcClasses", () => {
  it("lists dyld shared cache classes (including __OBJC_RO names), newly loaded framework classes, and runtime-registered classes", () => {
    void RuntimeClass;
    // One that the target app hasn't loaded yet.
    const [framework, objcClass] = [
      ["NotificationCenter", "NCWidgetController"],
      ["EventKit", "EKEventStore"],
      ["MessageUI", "MFMailComposeViewController"],
    ].find(([name, objcClass]) => Process.findModuleByName(name) === null && !(objcClass in ObjC.classes))!;
    const module = Module.load(`/System/Library/Frameworks/${framework}.framework/${framework}`);
    const names = loadedObjcClassNames();

    expect(names).toContain("NSString");
    expect(names).toContain(objcClass);
    expect(names).toContain(RUNTIME_CLASS_NAME);
    expect(objcClassNamesInModules([module])).toContain(objcClass);
  });

  it("returns an empty array when given no modules", () => {
    expect(objcClassNamesInModules([])).toEqual([]);
  });

  it("returns null when more Objective-C images match than maxImages allows", () => {
    expect(objcClassNamesInModules(Process.enumerateModules(), 2)).toBeNull();
  });
});
