import ObjC from "frida-objc-bridge";
import { loadedObjcClassNames } from "./objcBridgeWorkarounds";
import type { FoundClass } from "./objcClasses";
import { ClassLookup, LoadedClassLists, objcClassNamesInModules } from "./objcClasses";
import { nameOfClass } from "./decoders/helpers/objcClassInfo";

const namesOf = (found: Map<string, FoundClass>, isSubclass: boolean): string[] =>
  [...found.values()].filter((each) => each.isSubclass === isSubclass).map(({ handle }) => nameOfClass(handle));

// Frameworks with a view controller, of which each test loads another one. The target app and other tests load some of them too.
const FRAMEWORKS = [
  ["PassKit", "PKAddPassesViewController"],
  ["Messages", "MSMessagesAppViewController"],
  ["GameKit", "GKGameCenterViewController"],
  ["IdentityLookupUI", "ILClassificationUIExtensionViewController"],
  ["StoreKit", "SKStoreProductViewController"],
  ["Twitter", "TWTweetComposeViewController"],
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

    expect(namesOf(found, false)).toEqual(["NSData"]);
    expect(namesOf(found, true)).toContain("NSMutableData");
    expect(namesOf(found, true)).toContain("__NSCFData");
    expect(namesOf(found, true)).not.toContain("NSData");
    expect(lookup.findLoaded(lists).size).toBe(0);
  });

  it("finds the classes with a pattern, and only other classes as subclasses", () => {
    const found = lookUp("NS*Data").findLoaded(new LoadedClassLists());

    expect(namesOf(found, false)).toContain("NSData");
    expect(namesOf(found, false)).toContain("NSMutableData");
    expect(namesOf(found, true)).toContain("__NSCFData");
    expect(namesOf(found, true)).not.toContain("NSMutableData");
  });

  it("finds no subclasses if the code of the class is enough, and is complete then", () => {
    const [lookup, withSubclasses, pattern] = [lookUp("NSData", false), lookUp("NSData"), lookUp("NS*Data", false)];

    const found = [lookup, withSubclasses, pattern].map((each) => namesOf(each.findLoaded(new LoadedClassLists()), true).length > 0);

    expect(found).toEqual([false, true, false]);
    expect([lookup, withSubclasses, pattern].map(({ isOpen }) => isOpen)).toEqual([false, true, true]);
  });

  it("finds nothing for a class that isn't loaded, until a module brings it", () => {
    const { modules, objcClass } = loadFramework();
    const [lookup, missing] = [objcClass, "FrookyClassThatIsNeverLoaded"].map((name) => lookUp(name));

    expect(namesOf(lookup.findInModules(modules), false)).toEqual([objcClass]);
    expect(missing.findLoaded(new LoadedClassLists()).size).toBe(0);
    expect(missing.findInModules(modules).size).toBe(0);
  });

  it("finds the subclasses in a module that loads later", () => {
    const lookup = lookUp("UIViewController");
    lookup.findLoaded(new LoadedClassLists());
    const { modules, objcClass } = loadFramework();

    const found = lookup.findInModules(modules);

    expect(namesOf(found, false)).toEqual([]);
    expect(namesOf(found, true)).toContain(objcClass);
  });
});
