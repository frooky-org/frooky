import { findType } from "frida-swift-bridge/abi";
import { findSwiftTypes } from "./swiftRuntimeTypes";

const found = (name: string): string[] =>
  [...findSwiftTypes(name).values()].map(({ kind, qualifiedName, module }) => `${kind} ${qualifiedName} in ${module.name}`);

describe("findSwiftTypes()", () => {
  // The resolver names the second one `(extension in Foundation):Foundation.URL.FormatStyle`.
  for (const [type, module] of [
    ["CryptoKit.Insecure.MD5", "CryptoKit"],
    ["Foundation.URL.FormatStyle", "Foundation"],
  ]) {
    it(`finds ${type} alone by its full name, and among others by each shorter one`, () => {
      const [, outer, name] = type.split(".");

      expect(found(type)).toEqual([`struct ${type} in ${module}`]);
      for (const shorter of [`${outer}.${name}`, name]) expect(found(shorter)).toContain(`struct ${type} in ${module}`);
    });
  }

  it("finds the types that match a pattern, also in an extension", () => {
    const types = found("Foundation.URL*");

    for (const type of ["Foundation.URL", "Foundation.URLRequest", "Foundation.URL.FormatStyle"])
      expect(types).toContain(`struct ${type} in Foundation`);
  });

  it("searches for a full name once, also if the bridge needs the type again to hook its methods", () => {
    found("Foundation.URL");
    const search = spyOn(ApiResolver.prototype, "enumerateMatches");
    try {
      expect(found("Foundation.URL")).toEqual(["struct Foundation.URL in Foundation"]);
      expect(findType("Foundation.URL")?.fullTypeName).toBe("Foundation.URL");
      expect(search).not.toHaveBeenCalled();
    } finally {
      search.mockRestore();
    }
  });

  it("finds nothing by a full name whose module has no such type", () => {
    expect(found("Foundation.MD5")).toEqual([]);
  });
});
