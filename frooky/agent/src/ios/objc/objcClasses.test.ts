import ObjC from "frida-objc-bridge";
import { loadedObjcClassNames } from "./objcBridgeWorkarounds";
import { objcClassNamesInModules } from "./objcClasses";

describe("objcClasses", () => {
  it("lists the classes of a framework that was just loaded", () => {
    // One that the target app hasn't loaded yet.
    const [framework, objcClass] = [
      ["NotificationCenter", "NCWidgetController"],
      ["EventKit", "EKEventStore"],
      ["MessageUI", "MFMailComposeViewController"],
    ].find(([name, objcClass]) => Process.findModuleByName(name) === null && !(objcClass in ObjC.classes))!;
    const module = Module.load(`/System/Library/Frameworks/${framework}.framework/${framework}`);

    expect(loadedObjcClassNames()).toContain(objcClass);
    expect(objcClassNamesInModules([module])).toContain(objcClass);
  });

  it("returns an empty array when given no modules", () => {
    expect(objcClassNamesInModules([])).toEqual([]);
  });

  it("returns null when more Objective-C images match than maxImages allows", () => {
    expect(objcClassNamesInModules(Process.enumerateModules(), 2)).toBeNull();
  });
});
