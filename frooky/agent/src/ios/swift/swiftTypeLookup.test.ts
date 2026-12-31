import type { FoundType } from "./swiftTypeLookup";
import { SwiftTypeLookup } from "./swiftTypeLookup";

const TARGET_APP = "MASTestApp";
const app = () => Process.findModuleByName(`${TARGET_APP}.debug.dylib`) ?? Process.getModuleByName(TARGET_APP);

const namesOf = (found: Map<string, FoundType>, by: FoundType["by"]): string[] =>
  [...found.values()]
    .filter((type) => type.by === by)
    .map(({ entry }) => `${entry.kind} ${entry.qualifiedName}`)
    .sort();

describe("SwiftTypeLookup", () => {
  it("finds a type by its name or a pattern, and stays open for a pattern only", () => {
    const [byName, byPattern] = ["CryptoKit.SHA256", "CryptoKit.SHA2*"].map((name) => new SwiftTypeLookup(name, false));

    expect(namesOf(byName.find(), "name")).toEqual(["struct CryptoKit.SHA256"]);
    expect(namesOf(byPattern.find(), "name")).toContain("struct CryptoKit.SHA256");
    expect([byName.isOpen, byPattern.isOpen]).toEqual([false, true]);
  });

  for (const name of ["CryptoKit.HashFunction", "HashFunction"]) {
    it(`finds the protocol ${name} and the types that implement it, each once`, () => {
      const lookup = new SwiftTypeLookup(name, false);

      const found = lookup.find();

      expect(namesOf(found, "name")).toEqual(["protocol CryptoKit.HashFunction"]);
      expect(namesOf(found, "protocol")).toContain("struct CryptoKit.SHA256");
      expect(namesOf(found, "protocol")).toContain("struct CryptoKit.Insecure.MD5");
      expect([lookup.protocols.length, lookup.isOpen]).toEqual([1, true]);
      expect(lookup.find().size).toBe(0);
    });
  }

  it("finds the types of an app that implement a protocol, also the subclasses of one and a type of another module, in a loaded and a new module", () => {
    for (const addedModules of [undefined, [app()]]) {
      const lookup = new SwiftTypeLookup(`${TARGET_APP}.MastgTokenStore`, false);

      const found = lookup.find(addedModules);

      expect(namesOf(found, "protocol")).toEqual([
        "class MASTestApp.MastgSecureCache",
        "class MASTestApp.MastgTokenCache",
        "enum MASTestApp.MastgTokenKind",
        "struct Foundation.URL",
        "struct MASTestApp.MastgTokenFile",
        "struct MASTestApp.MastgTokenList",
      ]);
      const [url] = [...found.values()].filter(({ entry }) => entry.qualifiedName === "Foundation.URL");
      expect([url.entry.module.name, url.entry.extensionModule?.name]).toEqual(["Foundation", app().name]);
    }
  });

  it("finds no protocol for a pattern or the name of a type", () => {
    const lookups = ["CryptoKit.HashFunctio*", "CryptoKit.SHA256"].map((name) => new SwiftTypeLookup(name, false));

    for (const lookup of lookups) lookup.find();

    expect(lookups.map(({ protocols }) => protocols.length)).toEqual([0, 0]);
  });

  it("finds the subclasses of a class if they are included, but none of a struct", () => {
    const baseStore = `${TARGET_APP}.MastgBaseStore`;
    const [alone, included, struct] = [
      new SwiftTypeLookup(baseStore, false),
      new SwiftTypeLookup(baseStore, true),
      new SwiftTypeLookup("CryptoKit.SHA256", true),
    ];

    expect(namesOf(alone.find(), "superclass")).toEqual([]);
    expect(namesOf(included.find(), "superclass")).toEqual(["class MASTestApp.MastgNumberStore", "class MASTestApp.MastgSecureStore"]);
    expect(namesOf(struct.find(), "superclass")).toEqual([]);
    expect([alone.isOpen, included.isOpen, struct.isOpen]).toEqual([false, true, false]);
  });

  it("finds a subclass that iOS only creates when the app uses it, and those of a generic class", () => {
    const [decoder, controller] = ["Foundation.JSONDecoder", "SwiftUI.UIHostingController"].map((name) => new SwiftTypeLookup(name, true));

    expect(namesOf(decoder.find(), "superclass")).toContain("class MASTestApp.MastgApiDecoder");
    expect(namesOf(controller.find(), "superclass").length).toBeGreaterThan(5);
  });

  it("finds a subclass in a module that loads later, also of a class that it already knows", () => {
    const lookup = new SwiftTypeLookup("Foundation.JSONDecoder", true);
    lookup.find([Process.getModuleByName("Foundation")]);

    expect(namesOf(lookup.find([app()]), "superclass")).toEqual(["class MASTestApp.MastgApiDecoder"]);
  });
});
