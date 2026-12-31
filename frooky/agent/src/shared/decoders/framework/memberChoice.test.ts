import type { Member } from "./decoderTypes";
import { matching, withClassOfHiddenFields } from "./memberChoice";

describe("withClassOfHiddenFields()", () => {
  const field = (name: string): Member<any> => ({ name, type: "int", read: () => null });

  it("adds the class to a field that one of a subclass hides", () => {
    const [ofC, ofB, ofA] = withClassOfHiddenFields([
      ["C", [field("a")]],
      ["B", [field("a"), field("b")]],
      ["app.A", [field("a"), field("b"), field("c")]],
    ]);
    const names = [ofC, ofB, ofA].map((fields) => fields.map(({ name }) => name));

    expect(names).toEqual([["a"], ["B.a", "b"], ["app.A.a", "app.A.b", "c"]]);
    const found = (name: string) => matching([ofC, ofB, ofA].flat(), name).map((member) => member.name);
    expect(found("a")).toEqual(["a", "B.a", "app.A.a"]);
    expect(found("a*")).toEqual(["a", "B.a", "app.A.a"]);
    expect(found("app.A.b")).toEqual(["app.A.b"]);
  });
});
