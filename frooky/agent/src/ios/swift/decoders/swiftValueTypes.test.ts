import { baseTypeOf, isFunctionType, qualifySwiftType, stripOptionalLayers, tupleElementsOf } from "./swiftValueTypes";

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
    expect(["Int??", "Swift.Optional<Optional<String>>", "Foundation.Data?", "Int"].map(stripOptionalLayers)).toEqual([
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

  it("tells a closure by its type, with or without attributes", () => {
    expect(["(Swift.Int) -> ()", "@escaping () async throws -> Swift.Int", "(Swift.Int, () -> ())", "Swift.Int"].map(isFunctionType)).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });
});
