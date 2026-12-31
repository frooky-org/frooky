import type { TypeShape } from "./nativeTypes";
import { cTypeOf, CTypes, cTypesOf, typeParts } from "./nativeTypes";
import type { NativeRegistry } from "./decoders/framework/nativeRegistry";
import { EMPTY_NATIVE_REGISTRY } from "./decoders/framework/nativeRegistry";

const registryWith = (parts: Partial<NativeRegistry>): NativeRegistry => ({ ...EMPTY_NATIVE_REGISTRY, ...parts });

describe("typeParts()", () => {
  it("splits a type into its name and its declarator, without qualifiers", () => {
    const parts = (type: string) => Object.values(typeParts(type));

    expect(parts("const GLfloat *")).toEqual(["GLfloat", "*"]);
    expect(parts("char *const  names [4]")).toEqual(["char", "*names[4]"]);
    expect(parts("unsigned   long const")).toEqual(["unsigned long", ""]);
    expect(parts("void * _Nonnull restrict")).toEqual(["void", "*"]);
    expect(parts("const std::string &&")).toEqual(["std::string", "*"]);
    expect(parts("nullable const char *")).toEqual(["char", "*"]);
    expect(parts("void (*)(int *)")).toEqual(["void", "(*)(int*)"]);
  });

  it("leaves the stars in the generics of a class to its name", () => {
    const parts = (type: string) => Object.values(typeParts(type));

    expect(parts("NSArray<NSString *> *")).toEqual(["NSArray<NSString *>", "*"]);
    expect(parts("NSDictionary<NSString *, NSArray<id> *> **")).toEqual(["NSDictionary<NSString *, NSArray<id> *>", "**"]);
    expect(parts("const std::vector<int *> &")).toEqual(["std::vector<int *>", "*"]);
  });
});

describe("cTypeOf()", () => {
  it("is the type without qualifiers, always written in the same way", () => {
    const types = ["const char *restrict", "CFTypeRef* _Nullable", "volatile  unsigned int", "char *const []", "const int &"];
    expect(types.map((type) => cTypeOf({ type }))).toEqual(["char *", "CFTypeRef *", "unsigned int", "char *[]", "int *"]);
    expect(cTypeOf({ type: "GLenum", cType: "unsigned int" })).toBe("unsigned int");
  });
});

describe("CTypes", () => {
  const types = new CTypes(
    registryWith({
      types: { CFIndex: "long", "struct tm": { fields: [["int", "tm_sec"]] }, "struct sockaddr": { decoder: "sockaddr" } },
      enumType: (name) => (name === "LAPolicy" ? "int64" : undefined),
      objects: { isType: (type) => /^CF\w+Ref$/.test(type), ruleFor: () => ({ decoder: "reference" }) },
    }),
    { GLenum: "unsigned int", Handle: "Id", Id: "void *", A: "B", B: "A", mat2: "float[2][2]", "struct point": { fields: [["int", "x"]] } },
  );

  it("names a type and what it stands for, step by step", () => {
    expect(types.namesOf("const GLenum *")).toEqual(["GLenum *", "unsigned int *"]);
    expect(types.namesOf("Handle*")).toEqual(["Handle *", "Id *", "void **"]);
    expect(types.namesOf("CFIndex[2]")).toEqual(["CFIndex[2]", "long[2]"]);
    expect(types.namesOf("int")).toEqual(["int"]);
    expect(types.namesOf("A")).toEqual(["A", "B", "A"]);
  });

  it("knows the shape of a type", () => {
    const shapes: [type: string, shape: TypeShape][] = [
      ["GLenum", { kind: "value", type: "uint" }],
      ["char16_t", { kind: "value", type: "uint16" }],
      ["GLenum **", { kind: "pointer", pointee: "GLenum *" }],
      ["char *const []", { kind: "pointer", pointee: "char *" }],
      ["char *[4]", { kind: "array", element: "char *", count: 4 }],
      ["mat2", { kind: "array", element: "float[2]", count: 2 }],
      ["mat2 *", { kind: "pointer", pointee: "mat2" }],
      ["struct tm", { kind: "struct", name: "struct tm", definition: { fields: [["int", "tm_sec"]] }, origin: "registry" }],
      ["struct point", { kind: "struct", name: "struct point", definition: { fields: [["int", "x"]] }, origin: "hookFile" }],
      ["LAPolicy", { kind: "value", type: "int64" }],
      ["CFStringRef", { kind: "object" }],
      ["CFStringRef *", { kind: "pointer", pointee: "CFStringRef" }],
      ["void (*)(int)", { kind: "pointer" }],
      ["struct sockaddr", { kind: "unknown" }],
      ["mode_t", { kind: "unknown" }],
      ["A", { kind: "unknown" }],
    ];
    for (const [type, shape] of shapes) expect([type, types.shapeOf(type)]).toEqual([type, shape]);
  });

  it("knows which types say a number of elements", () => {
    for (const type of ["int", "uint8_t", "size_t", "GLenum", "LAPolicy"]) expect([type, types.countIn(type)]).toEqual([type, "value"]);
    for (const type of ["int *", "uint8_t *", "size_t **", "GLenum *"]) expect([type, types.countIn(type)]).toEqual([type, "pointee"]);
    const others = ["double", "float", "bool", "void", "void *", "char *", "unsigned char *", "double *", "int[2]", "struct point", "struct point *"];
    for (const type of [...others, "CFStringRef", "void (*)(int)", "mode_t"]) expect([type, types.countIn(type)]).toEqual([type, undefined]);
  });
});

describe("cTypesOf()", () => {
  it("is the same for all values without definitions, which those of a hook file don't change", () => {
    const registry = registryWith({ types: { CFIndex: "long" } });
    const shared = cTypesOf(registry);
    const ofHookFile = cTypesOf(registry, { CFIndex: "float", GLenum: "unsigned int" });

    expect(cTypesOf(registry, {})).toBe(shared);
    expect(["CFIndex", "GLenum"].map((type) => ofHookFile.resolve(type))).toEqual(["float", "unsigned int"]);
    expect(["CFIndex", "GLenum"].map((type) => shared.resolve(type))).toEqual(["long", "GLenum"]);
    expect(cTypesOf(registryWith({})).resolve("CFIndex")).toBe("CFIndex");
  });
});
