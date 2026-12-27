import { exceptionOfText } from "./decodedValue";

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
