import ObjC from "frida-objc-bridge";
import Swift from "frida-swift-bridge";
import { metadataOf } from "frida-swift-bridge/abi";
import { nameOfType } from "./swiftMetadata";
import {
  baseTypeOf,
  forgetMissingTypes,
  isClassType,
  isFunctionType,
  isObjcClassName,
  metadataOfType,
  qualifySwiftType,
  storedFieldsOf,
  tupleElementsOf,
} from "./swiftValueTypes";

describe("swiftValueTypes", () => {
  it("qualifies a type of the standard library declared without its module, and leaves other types as they are", () => {
    expect(["Int", " String ", "Foundation.Data", "[Int]", "Int?", "__C.NSString", "A", "B1", "Self", "Any"].map(qualifySwiftType)).toEqual([
      "Swift.Int",
      "Swift.String",
      "Foundation.Data",
      "[Int]",
      "Int?",
      "__C.NSString",
      "A",
      "B1",
      "Self",
      "Any",
    ]);
  });

  it("strips every layer of Optional, written as ? or Optional<>", () => {
    expect(["Int??", "Swift.Optional<Optional<String>>", "Foundation.Data?", "Int"].map(baseTypeOf)).toEqual([
      "Swift.Int",
      "Swift.String",
      "Foundation.Data",
      "Swift.Int",
    ]);
  });

  it("names an array and a dictionary without their sugar and without Optional, and leaves the arguments of other types", () => {
    expect(["[Int]?", "[String : [Int]]", "Swift.Set<[Int]>", "Foundation.Data"].map(baseTypeOf)).toEqual([
      "Swift.Array<Swift.Int>",
      "Swift.Dictionary<Swift.String, Swift.Array<Swift.Int>>",
      "Swift.Set<[Int]>",
      "Foundation.Data",
    ]);
  });

  it("lists the elements of a tuple with their labels", () => {
    expect(tupleElementsOf("(name: Swift.String, Int)")).toEqual([{ label: "name", type: "Swift.String" }, { type: "Swift.Int" }]);
    expect(tupleElementsOf("()")).toEqual([]);
  });

  it("takes a type in parentheses, a closure and a named type for no tuple", () => {
    expect(tupleElementsOf("(Swift.Int)")).toBeUndefined();
    expect(tupleElementsOf("(Swift.Int, Swift.Int) -> ()")).toBeUndefined();
    expect(tupleElementsOf("Swift.Int")).toBeUndefined();
  });

  it("knows a type whose library has loaded since, once it looks for it again or a value has it", () => {
    const library = "ManagedSettingsUI";
    const [struct, swiftClass, objcClass] = [`${library}.ShieldConfiguration`, `${library}.ShieldConfigurationDataSource`, "FrookyLateClass"];
    const known = () => ({
      types: [struct, swiftClass, `__C.${objcClass}`].map((type) => metadataOfType(type) !== undefined),
      fields: storedFieldsOf(struct).length > 0,
      swiftClass: isClassType(swiftClass),
      objcClass: isObjcClassName(`__C.${objcClass}`),
    });
    const nothing = { types: [false, false, false], fields: false, swiftClass: false, objcClass: false };
    expect(known()).toEqual(nothing);

    Module.load(`/System/Library/Frameworks/${library}.framework/${library}`);
    ObjC.registerClass({ name: objcClass });

    // To look for them takes milliseconds, which a hooked call doesn't wait for.
    expect(known()).toEqual(nothing);
    nameOfType(metadataOf(Swift.type(swiftClass)!));
    expect(known()).toEqual({ ...nothing, types: [false, true, false], swiftClass: true });
    forgetMissingTypes();
    expect(known()).toEqual({ types: [true, true, true], fields: true, swiftClass: true, objcClass: true });
  });

  it("lists the fields of a class with those that it inherits", () => {
    const [decoder, inherited] = ["MASTestApp.MastgApiDecoder", "Foundation.JSONDecoder"].map((type) => storedFieldsOf(type).map(({ name }) => name));
    expect(inherited.length).toBeGreaterThan(0);
    expect(decoder).toEqual(inherited);
  });

  it("tells a closure by its type, with or without attributes", () => {
    expect(["(Swift.Int) -> ()", "@escaping () async throws -> Swift.Int", "(Swift.Int, () -> ())", "Swift.Int"].map(isFunctionType)).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });
});
