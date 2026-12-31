import ObjC from "frida-objc-bridge";
import { logger } from "../../../shared/logger";
import { nameOfClass } from "../decoders/helpers/objcClassInfo";
import type { FoundClass } from "../objcClasses";
import type { ResolvedMethod } from "./objcMethodResolver";
import { needsSubclasses, resolveObjcMethods } from "./objcMethodResolver";

const BASE = "FrookyResolverBase";
const method = { retType: "void", argTypes: [], implementation: () => {} } as ObjC.MethodSpec<any>;
// The bridge deletes a registered class once nothing refers to it any more.
const registered: ObjC.Object[] = [];
function register(name: string, superclass: ObjC.Object, ...methods: string[]): ObjC.Object {
  const objcClass: ObjC.Object =
    ObjC.classes[name] ?? ObjC.registerClass({ name, super: superclass, methods: Object.fromEntries(methods.map((each) => [each, method])) });
  registered.push(objcClass);
  return objcClass;
}

const Base = register(BASE, ObjC.classes.NSObject, "- load", "- save", "- _hidden", "+ shared", "- description");
const Child = register(`${BASE}Child`, Base, "- save", "- own", "- _own");
const Sibling = register(`${BASE}Sibling`, Base, "- other");
const Grandchild = register(`${BASE}Grandchild`, Child, "- load", "- own", "- extra", "+ shared");

function resolve(objcClass: string, methodName: string, classes: ObjC.Object[], subclasses: ObjC.Object[] = [], includeSubclasses = false): string[] {
  const found = [...foundBy("name", classes), ...foundBy("superclass", subclasses)];
  const allClasses = classes.map(({ handle }) => handle);
  return resolveObjcMethods({ found, allClasses }, { objcClass, method: methodName, includeSubclasses }).map(describe_).sort();
}

const foundBy = (by: FoundClass["by"], classes: ObjC.Object[]): FoundClass[] => classes.map(({ handle }) => ({ handle, by }));

const shortName = (name: string) => name.replace(BASE, "Base").replace("BaseC", "C").replace("BaseS", "S").replace("BaseG", "G");
const describe_ = ({ name, holder, inheritedBy }: ResolvedMethod): string =>
  `${name} of ${shortName(nameOfClass(holder))}${inheritedBy ? ` for ${inheritedBy.map(shortName).join(", ")}` : ""}`;

describe("resolveObjcMethods()", () => {
  describe("a selector", () => {
    it("is the method that the class has itself, or the one that it inherits", () => {
      expect(resolve("Child", "-save", [Child])).toEqual(["- save of Child"]);
      expect(resolve("Child", "-load", [Child])).toEqual(["- load of Base for Child"]);
      expect(resolve("Child", "+shared", [Child])).toEqual(["+ shared of Base for Child"]);
      expect(resolve("Child", "-_hidden", [Child])).toEqual(["- _hidden of Base for Child"]);
      expect(resolve("Child", "-missing", [Child])).toEqual([]);
    });

    it("can be one of the root class", () => {
      expect(resolve("Child", "-hash", [Child])).toEqual(["- hash of NSObject for Child"]);
    });

    it("without `-` or `+` is both methods of the class itself, but only one that it inherits", () => {
      expect(resolve("Base", "shared", [Base])).toEqual(["+ shared of Base"]);
      expect(resolve("Child", "description", [Child])).toEqual(["- description of Base for Child"]);
    });

    it("isn't the method of a subclass, unless the class leaves it to its subclasses", () => {
      expect(resolve("Base", "-load", [Base], [Child, Sibling, Grandchild])).toEqual(["- load of Base"]);
      expect(resolve("Child", "-load", [Child], [Grandchild])).toEqual(["- load of Base for Child"]);
      expect(resolve("Base", "+shared", [Base], [Child, Grandchild])).toEqual(["+ shared of Base"]);
      expect(resolve("Base", "-extra", [Base], [Child, Grandchild])).toEqual(["- extra of Grandchild"]);
      expect(resolve("Base", "-own", [Base], [Child, Grandchild])).toEqual(["- own of Child", "- own of Grandchild"]);
    });

    it("is also that of each subclass that overrides it, with includeSubclasses", () => {
      expect(resolve("Base", "-load", [Base], [Child, Sibling, Grandchild], true)).toEqual(["- load of Base", "- load of Grandchild"]);
      expect(resolve("Child", "-load", [Child], [Grandchild], true)).toEqual(["- load of Base for Child", "- load of Grandchild"]);
      expect(resolve("Base", "+shared", [Base], [Child, Grandchild], true)).toEqual(["+ shared of Base", "+ shared of Grandchild"]);
      expect(resolve("Child", "-*", [Child], [Grandchild], true)).toEqual([
        "- _own of Child",
        "- description of Base for Child",
        "- load of Base for Child",
        "- load of Grandchild",
        "- own of Child",
        "- own of Grandchild",
        "- save of Child",
      ]);
    });

    it("is that of each subclass with code for an abstract class of Apple", () => {
      const { NSUUID } = ObjC.classes;
      const Concrete = register("FrookyConcreteUUID", NSUUID, "- UUIDString", "- extra");
      const Inheriting = register("FrookyInheritingUUID", Concrete);

      const hooked = [
        resolve("NSUUID", "-UUIDString", [NSUUID], [Concrete, Inheriting]),
        resolve("NSUUID", "-UUIDS*", [NSUUID], [Concrete, Inheriting]),
      ];

      expect(hooked).toEqual(Array(2).fill(["- UUIDString of FrookyConcreteUUID", "- UUIDString of NSUUID"]));
      expect(resolve("FrookyConcreteUUID", "-UUIDString", [Concrete])).toEqual(["- UUIDString of FrookyConcreteUUID"]);
    });
  });

  describe("a pattern", () => {
    it("matches the methods of the class and those that it inherits, without private ones and those of the root class", () => {
      expect(resolve("Child", "-*", [Child])).toEqual([
        "- _own of Child",
        "- description of Base for Child",
        "- load of Base for Child",
        "- own of Child",
        "- save of Child",
      ]);
      expect(resolve("Child", "*", [Child]).filter((name) => name.startsWith("+"))).toEqual(["+ shared of Base for Child"]);
      expect(resolve("Base", "-*o*", [Base])).toEqual(["- description of Base", "- load of Base"]);
    });

    it("matches nothing in a subclass, and for an abstract class of Apple only what this one has too", () => {
      const { NSUUID } = ObjC.classes;
      const Concrete = register("FrookyConcreteUUID", NSUUID, "- UUIDString", "- extra");

      expect(resolve("Child", "*", [Child], [Grandchild])).toEqual(resolve("Child", "*", [Child]));
      expect(resolve("NSUUID", "*", [NSUUID], [Concrete]).filter((name) => name.endsWith("FrookyConcreteUUID"))).toEqual([
        "- UUIDString of FrookyConcreteUUID",
      ]);
    });
  });

  describe("a pattern of classes", () => {
    it("hooks a method once for all classes that inherit it", () => {
      expect(resolve("*Base*", "-load", [Child, Sibling])).toEqual(["- load of Base for Child, Sibling"]);
    });

    it("hooks it only in the superclass if this one matches too", () => {
      expect(resolve("*Base*", "-load", [Child, Base, Sibling])).toEqual(["- load of Base"]);
      expect(resolve("*Base*", "-load", [Grandchild, Child])).toEqual(["- load of Base for Child", "- load of Grandchild"]);
    });
  });

  describe("a protocol", () => {
    const NAME = "FrookyResolverStore";
    const spec = { retType: "void", argTypes: [] } as ObjC.ProtocolMethodSpec;
    const methods = { "- save": spec, "- refresh": { ...spec, optional: true }, "+ shared": spec } as Record<string, ObjC.ProtocolMethodSpec>;
    const protocol: ObjC.Protocol = ObjC.protocols[NAME] ?? ObjC.registerProtocol({ name: NAME, methods });
    const Cache = register(`${NAME}Cache`, ObjC.classes.NSObject, "- save");
    const TokenCache = register(`${NAME}TokenCache`, Cache);
    const SecureCache = register(`${NAME}SecureCache`, TokenCache, "- save", "- encrypt");
    const TokenFile = register(`${NAME}TokenFile`, ObjC.classes.NSObject, "- save", "- refresh", "- path", "+ shared");
    const implementing = [TokenCache, SecureCache, TokenFile];

    // The method, the class that has it, those that inherit it, and the class of the event.
    function resolveAll(methodName: string, named: ObjC.Object[] = [], classes = implementing): string[] {
      const found = [...foundBy("name", named), ...foundBy("protocol", classes)];
      const allClasses = found.map(({ handle }) => handle);
      return resolveObjcMethods({ found, allClasses, protocol }, { objcClass: NAME, method: methodName })
        .map((resolved) => `${describe_(resolved)} as ${resolved.objcClass}`.replaceAll(new RegExp(`${NAME}(?=[A-Z])`, "g"), ""))
        .sort();
    }

    it("is the method of every class that implements it, also an inherited one", () => {
      expect(resolveAll("-save")).toEqual([
        `- save of Cache for TokenCache as ${NAME}`,
        "- save of SecureCache as SecureCache",
        "- save of TokenFile as TokenFile",
      ]);
      expect(resolveAll("+shared")).toEqual(["+ shared of TokenFile as TokenFile"]);
    });

    it("is nothing in a class without an optional method", () => {
      expect(resolveAll("-refresh")).toEqual(["- refresh of TokenFile as TokenFile"]);
      expect(resolveAll("-refresh", [], [TokenCache, SecureCache])).toEqual([]);
    });

    it("can be a method that only the classes have, but a pattern only matches what the protocol declares", () => {
      expect(resolveAll("-encrypt")).toEqual(["- encrypt of SecureCache as SecureCache"]);
      expect(resolveAll("*")).toEqual([
        "+ shared of TokenFile as TokenFile",
        "- refresh of TokenFile as TokenFile",
        `- save of Cache for TokenCache as ${NAME}`,
        "- save of SecureCache as SecureCache",
        "- save of TokenFile as TokenFile",
      ]);
      expect(resolveAll("-re*")).toEqual(["- refresh of TokenFile as TokenFile"]);
    });

    it("is also the method of the class with the same name", () => {
      const Named = register(NAME, ObjC.classes.NSObject, "- save", "- path");

      expect(resolveAll("-save", [Named], [TokenFile])).toEqual([`- save of ${NAME} as ${NAME}`, "- save of TokenFile as TokenFile"]);
      expect(resolveAll("-*", [Named], [TokenFile])).toEqual([
        "- path of FrookyResolverStore as FrookyResolverStore",
        "- refresh of TokenFile as TokenFile",
        "- save of FrookyResolverStore as FrookyResolverStore",
        "- save of TokenFile as TokenFile",
      ]);
    });
  });

  it("sends no message to a class that only a pattern or a protocol finds, as this would run its +initialize", () => {
    let initialized = 0;
    const Lazy = ObjC.registerClass({
      name: `FrookyResolverLazy${Date.now()}`,
      methods: { "+ initialize": { retType: "void", argTypes: [], implementation: () => void initialized++ } },
    });
    const allClasses = [Lazy.handle];
    const declaration = { objcClass: "FrookyResolverLazy*", method: "missing" };

    for (const by of ["name", "protocol"] as const) expect(resolveObjcMethods({ found: foundBy(by, [Lazy]), allClasses }, declaration)).toEqual([]);
    expect(initialized).toBe(0);
  });

  it("says from which superclass a class inherits the methods", () => {
    const infoSpy = spyOn(logger, "info");
    resolve("Child", "-load", [Child]);
    resolve("Child", "-*", [Child]);
    resolve("*Base*", "-load", [Child, Sibling]);
    const messages = infoSpy.mock.calls.map(([message]) => message as string);
    infoSpy.mockRestore();

    expect(messages).toEqual([
      `'Child' inherits '-load' from '${BASE}'. Only the calls on 'Child' and its subclasses are recorded.`,
      `'Child' inherits 2 methods that match '-*' from '${BASE}'. Only the calls on 'Child' and its subclasses are recorded.`,
      `Classes that match '*Base*' inherit '-load' from '${BASE}'. Only the calls on these classes and their subclasses are recorded.`,
    ]);
  });
});

describe("needsSubclasses()", () => {
  for (const [objcClass, method, expected, declared, includeSubclasses] of [
    [BASE, "-load", false],
    [`${BASE}Child`, "-load", false],
    // Only its subclass Grandchild implements it.
    [BASE, "-extra", true],
    [BASE, "extra", true],
    [BASE, "-ex*", false],
    [BASE, "-extra", false, "FrookyResolver*"],
    ["NSObject", "-extra", false],
    ["NSArray", "-count", true],
    ["NSArray", "-*", true],
    ["NSMutableArray", "-count", true, "NS*Array"],
    // iOS has no own alloc for it, although its objects are of a private subclass.
    ["UIPasteboard", "-setString:", false],
    ["UIPasteboard", "-setString:", true, undefined, true],
    ["NSURLRequest", "-URL", false],
    ["NSURLRequest", "-URL", true, undefined, true],
    ["NSURLRequest", "-*", true, "NSUR*", true],
    ["NSObject", "-description", false, undefined, true],
  ] as const) {
    const by = `${declared ? ` by the pattern ${declared}` : ""}${includeSubclasses ? " with includeSubclasses" : ""}`;
    it(`is ${expected} for ${method} of ${objcClass}${by}`, () => {
      const declaration = { objcClass: declared ?? objcClass, method, includeSubclasses };
      expect(needsSubclasses(ObjC.classes[objcClass].handle, declaration)).toBe(expected);
    });
  }
});
