import type { InputStructField, InputTypeDefinitions } from "../input/inputStructTypes";
import { EMPTY_NATIVE_REGISTRY } from "./decoders/framework/nativeRegistry";
import { StructLayouts } from "./nativeStructs";
import { CTypes } from "./nativeTypes";
import { cModuleUnavailableReason } from "../gum/cModule";

const canCompileCModule = cModuleUnavailableReason() === undefined;
const itWithCModule = canCompileCModule ? it : it.skip;
const layoutsOf = (definitions: InputTypeDefinitions) => new StructLayouts(new CTypes(EMPTY_NATIVE_REGISTRY, definitions));

describe("StructLayouts", () => {
  itWithCModule("place the fields as the C compiler does", () => {
    const module = new CModule(`
#include <stdint.h>
#include <stddef.h>
struct point { int x; int y; };
struct color { uint8_t r; uint8_t g; uint8_t b; };
struct all { uint8_t kind; const char *text; uint16_t count; char tag[7]; struct color colors[3]; struct point origin[2]; double scale; uint8_t end; };
void layout(int *out) {
  int offsets[] = { offsetof(struct all, kind), offsetof(struct all, text), offsetof(struct all, count), offsetof(struct all, tag),
    offsetof(struct all, colors), offsetof(struct all, origin), offsetof(struct all, scale), offsetof(struct all, end), sizeof(struct all) };
  for (int i = 0; i != 9; i++) out[i] = offsets[i];
}`);
    const memory = Memory.alloc(36);
    new NativeFunction(module.layout as NativePointer, "void", ["pointer"])(memory);
    const fields: InputStructField[] = [
      ["uint8_t", "kind"],
      ["const char *", "text"],
      ["uint16_t", "count"],
      ["char[7]", "tag"],
      ["struct color[3]", "colors"],
      ["struct point[2]", "origin"],
      ["double", "scale"],
      ["uint8_t", "end"],
    ];
    const point: InputStructField[] = [
      ["int", "x"],
      ["int", "y"],
    ];
    const color = ["r", "g", "b"].map((name): InputStructField => ["uint8_t", name]);
    const { fields: placed, size } = layoutsOf({ "struct point": { fields: point }, "struct color": { fields: color } }).layoutOf("struct all", {
      fields,
    });

    expect([...placed.map(({ offset }) => offset), size]).toEqual(Array.from({ length: 9 }, (_, i) => memory.add(i * 4).readS32()));
  });

  it("take the 'offset' of a field and the 'size' of a struct", () => {
    const { fields, size } = layoutsOf({}).layoutOf("struct opaque", {
      size: 64,
      fields: [
        ["int", "id", { offset: 4 }],
        ["char *", "name", { offset: 24 }],
        ["short", "next"],
        { type: "int", name: "flags", settings: { offset: 40 } },
      ],
    });
    expect([...fields.map(({ offset }) => offset), size]).toEqual([4, 24, 32, 40, 64]);
  });

  it("say what is wrong with a struct, by the name of the field", () => {
    const errorOf = (...fields: InputStructField[]) => {
      const definitions = { "struct s": { fields }, "struct t": { fields: [["struct s", "s"] as InputStructField] }, Id: "wide_t" };
      try {
        layoutsOf(definitions).layoutOf("struct s", definitions["struct s"]);
      } catch (e) {
        return (e as Error).message;
      }
      return undefined;
    };

    expect(errorOf(["struct s", "self"])).toContain("'struct s' contains itself");
    expect(errorOf(["struct t", "other"])).toContain("'struct s' contains itself");
    expect(errorOf(["struct s *", "next"])).toBeUndefined();
    expect(errorOf(["int", "a"], ["int", "a"])).toBe("'struct s' has two fields 'a'");
    expect(errorOf(["wide_t", "a"])).toContain("frooky doesn't know the type 'wide_t' of the field 'a' of 'struct s'. Use");
    expect(errorOf(["Id", "a"])).toContain("frooky doesn't know the type 'Id' of the field 'a' of 'struct s', which stands for 'wide_t'");
    expect(errorOf(["void", "a"])).toContain("frooky doesn't know the type 'void'");
    expect(errorOf(["int[0]", "a"])).toContain("array without elements");
    expect(errorOf(["int[]", "a"])).toContain("array without a length");
    expect(errorOf(["int", "a", { slice: { length: 2 } }])).toContain(
      "The field 'a' of 'struct s' has a 'slice', which only a pointer or an array can have",
    );
    expect(errorOf(["char *", "a", { slice: { length: "len" } }])).toContain(
      "'slice.length: len' of the field 'a' of 'struct s' names no field of the struct",
    );
    for (const type of ["double", "char *", "void *"]) {
      expect(errorOf(["char *", "a", { slice: { length: "len" } }], [type, "len"])).toBe(
        `'slice.length: len' of the field 'a' of 'struct s' needs an integer, but 'len' has the type ${type}`,
      );
    }
    for (const type of ["uint8_t", "size_t *"]) expect(errorOf(["char *", "a", { slice: { length: "len" } }], [type, "len"])).toBeUndefined();
  });
});
