import ObjC from "frida-objc-bridge";
import { loadedObjcClassNames } from "./objcBridgeWorkarounds";
import type { FoundClass } from "./objcClasses";
import { ClassLookup, LoadedClassLists, objcClassNamesInModules } from "./objcClasses";
import { nameOfClass } from "./decoders/helpers/objcClassInfo";

const namesOf = (found: Map<string, FoundClass>, by: FoundClass["by"]): string[] =>
  [...found.values()].filter((each) => each.by === by).map(({ handle }) => nameOfClass(handle));

// Frameworks with a view controller, of which each test loads another one. The target app and other tests load some of them too.
const FRAMEWORKS = [
  ["PassKit", "PKAddPassesViewController"],
  ["Messages", "MSMessagesAppViewController"],
  ["GameKit", "GKGameCenterViewController"],
  ["IdentityLookupUI", "ILClassificationUIExtensionViewController"],
  ["StoreKit", "SKStoreProductViewController"],
  ["Twitter", "TWTweetComposeViewController"],
  ["FileProviderUI", "FPUIActionExtensionViewController"],
  ["QuickLook", "QLPreviewController"],
  ["VisionKit", "VNDocumentCameraViewController"],
];

// `modules` are all that this loads, as the class can be in another one.
function loadFramework(): { objcClass: string; modules: Module[] } {
  for (let next = FRAMEWORKS.shift(); next !== undefined; next = FRAMEWORKS.shift()) {
    const [framework, objcClass] = next;
    if (objcClass in ObjC.classes) continue;
    const loaded = new Set(Process.enumerateModules().map(({ path }) => path));
    Module.load(`/System/Library/Frameworks/${framework}.framework/${framework}`);
    return { objcClass, modules: Process.enumerateModules().filter(({ path }) => !loaded.has(path)) };
  }
  throw new Error("All frameworks of this test are loaded already");
}

describe("objcClassNamesInModules()", () => {
  it("lists the classes of a framework that was just loaded", () => {
    const { modules, objcClass } = loadFramework();

    expect(loadedObjcClassNames()).toContain(objcClass);
    expect(objcClassNamesInModules(modules)).toContain(objcClass);
  });

  it("lists the classes of several modules, and none for a library without classes", () => {
    const [foundation, libsystem] = [ObjC.api.class_getImageName(ObjC.classes.NSURL.handle).readUtf8String(), "libsystem_c.dylib"];
    const modules = [Process.getModuleByName(foundation.split("/").pop()), Process.getModuleByName(libsystem)];

    expect(objcClassNamesInModules(modules)).toContain("NSURL");
    expect(objcClassNamesInModules(modules.slice(1))).toEqual([]);
    expect(objcClassNamesInModules([])).toEqual([]);
  });
});

describe("ClassLookup", () => {
  const lookUp = (className: string, needsSubclasses = true) => new ClassLookup(className, () => needsSubclasses);

  it("finds a class and its subclasses, each once", () => {
    const lookup = lookUp("NSData");
    const lists = new LoadedClassLists();

    const found = lookup.findLoaded(lists);

    expect(namesOf(found, "name")).toEqual(["NSData"]);
    expect(namesOf(found, "superclass")).toContain("NSMutableData");
    expect(namesOf(found, "superclass")).toContain("__NSCFData");
    expect(namesOf(found, "superclass")).not.toContain("NSData");
    expect(lookup.findLoaded(lists).size).toBe(0);
  });

  it("finds the classes with a pattern, and only other classes as subclasses", () => {
    const found = lookUp("NS*Data").findLoaded(new LoadedClassLists());

    expect(namesOf(found, "name")).toContain("NSData");
    expect(namesOf(found, "name")).toContain("NSMutableData");
    expect(namesOf(found, "superclass")).toContain("__NSCFData");
    expect(namesOf(found, "superclass")).not.toContain("NSMutableData");
  });

  it("finds no subclasses if the code of the class is enough, and is complete then", () => {
    const [lookup, withSubclasses, pattern] = [lookUp("NSData", false), lookUp("NSData"), lookUp("NS*Data", false)];

    const found = [lookup, withSubclasses, pattern].map((each) => namesOf(each.findLoaded(new LoadedClassLists()), "superclass").length > 0);

    expect(found).toEqual([false, true, false]);
    expect([lookup, withSubclasses, pattern].map(({ isOpen }) => isOpen)).toEqual([false, true, true]);
  });

  it("finds nothing for a class that isn't loaded, until a module brings it", () => {
    const { modules, objcClass } = loadFramework();
    const [lookup, missing] = [objcClass, "FrookyClassThatIsNeverLoaded"].map((name) => lookUp(name));

    expect(namesOf(lookup.findInModules(modules), "name")).toEqual([objcClass]);
    expect(missing.findLoaded(new LoadedClassLists()).size).toBe(0);
    expect(missing.findInModules(modules).size).toBe(0);
  });

  it("finds the subclasses in a module that loads later", () => {
    const lookup = lookUp("UIViewController");
    lookup.findLoaded(new LoadedClassLists());
    const { modules, objcClass } = loadFramework();

    const found = lookup.findInModules(modules);

    expect(namesOf(found, "name")).toEqual([]);
    expect(namesOf(found, "superclass")).toContain(objcClass);
  });

  describe("with the name of a protocol", () => {
    const registerProtocol = (name: string): ObjC.Protocol => ObjC.protocols[name] ?? ObjC.registerProtocol({ name });
    // The bridge deletes a registered class once nothing refers to it any more.
    const registered: ObjC.Object[] = [];
    function registerClass(name: string, superclass = ObjC.classes.NSObject, protocols: ObjC.Protocol[] = []): ObjC.Object {
      const objcClass: ObjC.Object = ObjC.classes[name] ?? ObjC.registerClass({ name, super: superclass, protocols });
      registered.push(objcClass);
      return objcClass;
    }

    it("finds the classes that implement it, each once, and stays open for others", () => {
      const Store = registerProtocol("FrookyLookupStore");
      const TokenCache = registerClass("FrookyLookupTokenCache", registerClass("FrookyLookupCache"), [Store]);
      // Declares it again, as its superclass does.
      registerClass("FrookyLookupSecureCache", TokenCache, [Store]);
      const lookup = lookUp("FrookyLookupStore");

      const found = lookup.findLoaded(new LoadedClassLists());

      expect(namesOf(found, "protocol").sort()).toEqual(["FrookyLookupSecureCache", "FrookyLookupTokenCache"]);
      expect([namesOf(found, "name"), namesOf(found, "superclass")]).toEqual([[], []]);
      expect(lookup.classes).toHaveLength(2);
      expect([lookup.isOpen, lookup.protocol?.name]).toEqual([true, "FrookyLookupStore"]);
      expect(lookup.findLoaded(new LoadedClassLists()).size).toBe(0);
    });

    it("finds the class with this name too", () => {
      const both = "FrookyLookupBoth";
      registerClass("FrookyLookupImplementing", registerClass(both), [registerProtocol(both)]);

      const found = lookUp(both).findLoaded(new LoadedClassLists());

      expect([namesOf(found, "name"), namesOf(found, "protocol")]).toEqual([[both], ["FrookyLookupImplementing"]]);
    });

    it("means the class for NSObject, and only classes with a pattern", () => {
      registerClass("FrookyLookupPatternCache", undefined, [registerProtocol("FrookyLookupPatternStore")]);
      const [root, pattern] = ["NSObject", "FrookyLookupPatternStor*"].map((name) => lookUp(name, false));

      expect([...root.findLoaded(new LoadedClassLists()).values()].map(({ by }) => by)).toEqual(["name"]);
      expect(pattern.findLoaded(new LoadedClassLists()).size).toBe(0);
    });

    it("finds the classes of a module that loads later", () => {
      const lookup = lookUp("NSCoding");
      lookup.findLoaded(new LoadedClassLists());
      const { modules, objcClass } = loadFramework();

      expect(namesOf(lookup.findInModules(modules), "protocol")).toContain(objcClass);
    });
  });
});
