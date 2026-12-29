import { decodedValueOf, exceptionOfText, ObjectId } from "./decodedValue";

describe("decodedValueOf()", () => {
  it("writes an object in a value with its objectId and no other field", () => {
    const owner = { dog: new ObjectId("Dog", "0x1", true), home: new ObjectId({ city: "Bern" }, "0x2") };

    expect(JSON.parse(JSON.stringify(decodedValueOf("Owner", "owner", owner)))).toEqual({
      type: "Owner",
      name: "owner",
      value: { dog: { value: "Dog", objectId: "0x1" }, home: { value: { city: "Bern" }, objectId: "0x2" } },
    });
  });
});

describe("exceptionOfText()", () => {
  it("splits the text of an exception into its type and what it says", () => {
    expect(exceptionOfText("a.B", "a.B: no port: x")).toEqual({ type: "a.B", value: "no port: x" });
    expect(exceptionOfText("a.B", "a.B")).toEqual({ type: "a.B" });
    expect(exceptionOfText("a.B", "a.B: ")).toEqual({ type: "a.B", value: "" });
  });

  it("keeps a text that the app writes in another way", () => {
    expect(exceptionOfText("a.B", "a.Base: x")).toEqual({ type: "a.B", value: "a.Base: x" });
  });
});
