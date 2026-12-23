import { readTypes } from "./inputTypes";

describe("readTypes()", () => {
  it("separates what a name stands for from how its values are decoded", () => {
    expect(
      readTypes({
        GLfloat: "float",
        uuid_t: ["unsigned char *", { decoder: "hex", slice: { length: 16 } }],
        "struct point": { fields: [["int", "x"]], size: 8, decoder: { fields: ["x"] }, maxDepth: 2 },
        "struct plain": { fields: [["int", "x"]] },
        "struct stat": { decoder: { fields: ["st_size"] } },
        "com.example.Session": { decoder: { call: ["get*", "is*"] }, maxLength: 5 },
        "android.content.ClipData$Item": { decoder: "fields" },
        int: ["int", { decoder: "fd" }],
      }),
    ).toEqual({
      definitions: {
        GLfloat: "float",
        uuid_t: "unsigned char *",
        "struct point": { fields: [["int", "x"]], size: 8 },
        "struct plain": { fields: [["int", "x"]] },
      },
      settings: {
        uuid_t: { decoder: "hex", slice: { length: 16 } },
        "struct point": { decoder: { fields: ["x"] }, maxDepth: 2 },
        "struct stat": { decoder: { fields: ["st_size"] } },
        "com.example.Session": { decoder: { call: ["get*", "is*"] }, maxLength: 5 },
        "android.content.ClipData.Item": { decoder: "fields" },
        int: { decoder: "fd" },
      },
    });
  });

  it("is empty without types, and needs the host to replace the enums of Apple's", () => {
    expect(readTypes()).toEqual({ definitions: {}, settings: {} });
    expect(() => readTypes({ Policy: ["NSInteger", { decoder: { constant: { enum: "LAPolicy" } } }] })).toThrow("the enum 'LAPolicy'");
  });
});
