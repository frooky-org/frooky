import { matchesSwiftType, unwrapOptionalTypeDeclaration } from "./swiftTypeNames";

describe("swiftTypeNames", () => {
  describe("matchesSwiftType()", () => {
    it("matches a type by the end of its module-qualified name", () => {
      expect(matchesSwiftType("String", "Swift.String")).toBe(true);
      expect(matchesSwiftType("Swift.String", "Swift.String")).toBe(true);
      expect(matchesSwiftType("Legacy.Checksum", "MyApp.Crypto.Legacy.Checksum")).toBe(true);
      expect(matchesSwiftType("NSDataBase64DecodingOptions", "__C.NSDataBase64DecodingOptions")).toBe(true);
      expect(matchesSwiftType("Int", "Swift.String")).toBe(false);
      expect(matchesSwiftType("Int64", "Swift.Int")).toBe(false);
      expect(matchesSwiftType("Other.Checksum", "MyApp.Crypto.Legacy.Checksum")).toBe(false);
    });

    it("matches an imported C type by the names of Apple's documentation", () => {
      expect(matchesSwiftType("Data.Base64DecodingOptions", "__C.NSDataBase64DecodingOptions")).toBe(true);
      expect(matchesSwiftType("Foundation.Data.Base64DecodingOptions", "__C.NSDataBase64DecodingOptions")).toBe(true);
      expect(matchesSwiftType("NSData.Base64DecodingOptions", "__C.NSDataBase64DecodingOptions")).toBe(true);
      expect(matchesSwiftType("URLRequest.CachePolicy", "__C.NSURLRequestCachePolicy")).toBe(true);
      expect(matchesSwiftType("Data.WritingOptions", "__C.NSDataBase64DecodingOptions")).toBe(false);
      expect(matchesSwiftType("Base64DecodingOptions", "__C.NSDataBase64DecodingOptions")).toBe(false);
      expect(matchesSwiftType("Data.Base64DecodingOptions", "Foundation.Data")).toBe(false);
    });

    it("matches Foundation's TimeInterval, an alias, by the type it names", () => {
      expect(matchesSwiftType("TimeInterval", "Swift.Double")).toBe(true);
      expect(matchesSwiftType("Foundation.TimeInterval", "Swift.Double")).toBe(true);
      expect(matchesSwiftType("[TimeInterval]", "Swift.Array<Swift.Double>")).toBe(true);
      expect(matchesSwiftType("TimeInterval", "Swift.Int")).toBe(false);
    });

    it("reads the sugar of arrays, dictionaries, Optionals and variadic arguments on both sides", () => {
      expect(matchesSwiftType("[Int]", "Swift.Array<Swift.Int>")).toBe(true);
      expect(matchesSwiftType("Array<Int>", "[Swift.Int]")).toBe(true);
      expect(matchesSwiftType("[String: Int]", "[Swift.String : Swift.Int]")).toBe(true);
      expect(matchesSwiftType("Dictionary<String, Int>", "[Swift.String : Swift.Int]")).toBe(true);
      expect(matchesSwiftType("URL?", "Swift.Optional<Foundation.URL>")).toBe(true);
      expect(matchesSwiftType("Optional<Int>", "Swift.Int?")).toBe(true);
      expect(matchesSwiftType("Int...", "Swift.Int...")).toBe(true);
      expect(matchesSwiftType("[String]", "[Swift.Int]")).toBe(false);
      expect(matchesSwiftType("[Int: Int]", "[Swift.String : Swift.Int]")).toBe(false);
      expect(matchesSwiftType("Int", "Swift.Int?")).toBe(false);
    });

    it("compares generic arguments only where the declared type has them", () => {
      expect(matchesSwiftType("Set<Int>", "Swift.Set<Swift.Int>")).toBe(true);
      expect(matchesSwiftType("Set", "Swift.Set<Swift.Int>")).toBe(true);
      expect(matchesSwiftType("Set<String>", "Swift.Set<Swift.Int>")).toBe(false);
    });

    it("compares tuples, closures and existentials element by element", () => {
      expect(matchesSwiftType("(Int, Double)", "(Swift.Int, Swift.Double)")).toBe(true);
      expect(matchesSwiftType("(name: String, isAdmin: Bool)", "(name: Swift.String, isAdmin: Swift.Bool)")).toBe(true);
      expect(matchesSwiftType("(user: String, isAdmin: Bool)", "(name: Swift.String, isAdmin: Swift.Bool)")).toBe(false);
      expect(matchesSwiftType("@escaping (String) -> Void", "@escaping (Swift.String) -> ()")).toBe(true);
      expect(matchesSwiftType("(Int) async throws -> String", "(Swift.Int) async throws -> Swift.String")).toBe(true);
      expect(matchesSwiftType("(Int) -> Int", "(Swift.Int) -> Swift.String")).toBe(false);
      expect(matchesSwiftType("any Shape", "any MyApp.Shape")).toBe(true);
      expect(matchesSwiftType("[String: Any]", "[Swift.String : Any]")).toBe(true);
      expect(matchesSwiftType("Int", "Any")).toBe(false);
    });

    it("ignores `inout`, which the symbol decides", () => {
      expect(matchesSwiftType("Int", "inout Swift.Int")).toBe(true);
      expect(matchesSwiftType("inout Int", "Swift.Int")).toBe(true);
    });

    it("looks for the generic arguments of a nested type among those of the whole name", () => {
      expect(matchesSwiftType("Inner<String>", "MyApp.Box<Swift.Int>.Inner<Swift.String>")).toBe(true);
      expect(matchesSwiftType("Box<Int>.Inner", "MyApp.Box<Swift.Int>.Inner<Swift.String>")).toBe(true);
      expect(matchesSwiftType("Box<Int>.Inner<String>", "MyApp.Box<Swift.Int>.Inner<Swift.String>")).toBe(true);
      expect(matchesSwiftType("Box<Bool>.Inner", "MyApp.Box<Swift.Int>.Inner<Swift.String>")).toBe(false);
    });

    it("matches a private type by its name with the discriminator, and a type of an extension without the extension", () => {
      const token = "MyApp.(Token in _52A34860FC1D9F87FB0A99C608112EB3)";
      expect(matchesSwiftType(token, token)).toBe(true);
      expect(matchesSwiftType("(Token in _52A34860FC1D9F87FB0A99C608112EB3)", token)).toBe(true);
      expect(matchesSwiftType(`[${token}]`, `Swift.Array<${token}>`)).toBe(true);
      expect(matchesSwiftType("Token", token)).toBe(false);
      expect(matchesSwiftType("String.Encoding", "(extension in Foundation):Swift.String.Encoding")).toBe(true);
      expect(matchesSwiftType("String.Comparator", "(extension in Foundation):Swift.String.Encoding")).toBe(false);
    });

    it("ignores `sending` and `nonisolated(nonsending)` in the type of a closure", () => {
      expect(matchesSwiftType("() async -> Int", "nonisolated(nonsending) () async -> Swift.Int")).toBe(true);
      expect(matchesSwiftType("() -> Int", "() -> sending Swift.Int")).toBe(true);
      expect(matchesSwiftType("() -> String", "() -> sending Swift.Int")).toBe(false);
    });

    it("matches every type to a generic parameter of the symbol", () => {
      expect(matchesSwiftType("[MyApp.DemoResult]", "A")).toBe(true);
      expect(matchesSwiftType("Int", "A.Element")).toBe(true);
      expect(matchesSwiftType("Int", "Self")).toBe(true);
    });
  });

  describe("unwrapOptionalTypeDeclaration()", () => {
    it("returns the type in an Optional, written as ? or Optional<>, with its name as it is written", () => {
      const types = ["Int?", "Swift.Optional<Foundation.URL>", "Optional<[Int]>", "(extension in Foundation):Swift.String.Encoding?"];
      expect(types.map(unwrapOptionalTypeDeclaration)).toEqual(["Int", "Foundation.URL", "[Int]", "(extension in Foundation):Swift.String.Encoding"]);
    });

    it("returns undefined for a type that isn't an Optional, also for a closure that returns one", () => {
      expect(unwrapOptionalTypeDeclaration("Swift.Int")).toBeUndefined();
      expect(unwrapOptionalTypeDeclaration("(Swift.Int) -> Swift.Int?")).toBeUndefined();
    });
  });
});
