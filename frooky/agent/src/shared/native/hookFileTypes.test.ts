import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_FROOKY_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../defaultValues";
import type { InputFrookyConfig } from "../input/frookyConfig";
import type { NativeHookDeclaration } from "../hook/hookDeclaration";
import { normalizeKindHooks } from "../hook/hookKind";
import { collectSkippedHooks } from "../hook/skippedHooks";
import type { InputNativeHook, InputNativeHookBase } from "../input/inputNativeHookCollection";
import { logger } from "../logger";
import type { NativeRegistry } from "./decoders/framework/nativeRegistry";
import { EMPTY_NATIVE_REGISTRY } from "./decoders/framework/nativeRegistry";
import { nativeHookKind } from "./nativeHookKind";

const registryWith = (parts: Partial<NativeRegistry>): NativeRegistry => ({ ...EMPTY_NATIVE_REGISTRY, ...parts });

describe("types of a hook file", () => {
  let warnSpy: Mock;

  beforeEach(() => {
    warnSpy = spyOn(logger, "warn");
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  const warnings = () => warnSpy.mock.calls.map(([message]) => String(message));

  function normalize(hooks: InputNativeHook[], types?: InputFrookyConfig["types"], registry?: NativeRegistry): NativeHookDeclaration[] {
    const kind = nativeHookKind({ build: () => ({ java: [], native: [] }) }, "android", registry);
    return normalizeKindHooks(kind, { types, hookCollections: [{ module: "libapp.so", hooks }] }, DEFAULT_FROOKY_SETTINGS, "hooks.yaml");
  }

  const cTypes = (type: string, types: InputFrookyConfig["types"]) =>
    normalize([{ symbol: "f", params: [type], returns: type }], types).map(({ params, returns }) => [
      params![0].type,
      params![0].cType,
      returns!.cType,
    ]);

  it("keep the name and give the type it stands for, also in pointers", () => {
    const types = { GLfloat: "float", Text: "char *", "enum color": "int", "gl::Id": "unsigned int", Id: "Handle", Handle: "int" };

    expect(cTypes("GLfloat", types)).toEqual([["GLfloat", "float", "float"]]);
    expect(cTypes("const GLfloat *", types)).toEqual([["const GLfloat *", "float *", "float *"]]);
    expect(cTypes("GLfloat[4]", types)).toEqual([["GLfloat[4]", "float[4]", "float[4]"]]);
    expect(cTypes("Text *", types)).toEqual([["Text *", "char **", "char **"]]);
    expect(cTypes("enum  color", types)).toEqual([["enum  color", "int", "int"]]);
    expect(cTypes("gl::Id", types)).toEqual([["gl::Id", "unsigned int", "unsigned int"]]);
    expect(cTypes("Id", types)).toEqual([["Id", "int", "int"]]);
    expect(warnings()).toEqual([]);
  });

  it("win over a type frooky knows by another spelling", () => {
    expect(cTypes("BOOL", { BOOL: "int" })).toEqual([["BOOL", "int", "int"]]);
    expect(cTypes("int", { GLfloat: "float" })).toEqual([["int", undefined, undefined]]);
  });

  it("give a value the entries that it uses, also in the fields of a struct, and no others", () => {
    const types: InputFrookyConfig["types"] = {
      coordinate_t: ["int", { decoder: "hex" }],
      "struct point": { fields: [["coordinate_t", "x"]], maxLength: 5 },
      "struct line": {
        fields: [
          ["struct point", "from"],
          ["struct line *", "next"],
        ],
      },
      GLfloat: "float",
    };
    const params: InputNativeHookBase["params"] = [
      ["const struct line *", "line"],
      ["GLfloat", "width"],
    ];
    const [hook] = normalize([{ symbol: "f", params, returns: "struct point *" }], types);
    const [line, width] = hook.params!;
    const settingsByType = { coordinate_t: { decoder: "hex" }, "struct point": { maxLength: 5 } };

    expect(Object.keys(line.types!)).toEqual(["struct line", "struct point", "coordinate_t"]);
    expect(line.settingsByType).toEqual(settingsByType);
    expect([width.types, width.settingsByType]).toEqual([{ GLfloat: "float" }, undefined]);
    expect(Object.keys(hook.returns!.types!)).toEqual(["struct point", "coordinate_t"]);
    expect(hook.returns!.settingsByType).toEqual(settingsByType);
    expect(warnings()).toEqual([]);
  });

  it("don't use a struct that frooky can't lay out or read, with one warning for all hooks that name the field", () => {
    const types: InputFrookyConfig["types"] = {
      "struct broken": { fields: [["wide_t", "value"]] },
      "struct outer": { fields: [["struct broken", "inner"]] },
      "struct bits": "struct bits { int flags : 3; };",
      "struct fine": { fields: [["int", "value"]] },
    };
    const hooks = normalize(
      [
        { symbol: "broken", params: [["struct broken *", "value"]] },
        { symbol: "fine", params: [["struct fine *", "value"]] },
      ],
      types,
    );

    expect(hooks.map(({ symbol, params }) => [symbol, params![0].types && Object.keys(params![0].types)])).toEqual([
      ["broken", undefined],
      ["fine", ["struct fine"]],
    ]);
    expect(warnings()).toHaveLength(3);
    for (const [i, reason] of ["'int flags : 3' is a bit-field", "field 'value' of 'struct broken'", "field 'value' of 'struct broken'"].entries()) {
      expect(warnings()[i]).toContain("of 'types' is not used, so a pointer to it is shown as an address: ");
      expect(warnings()[i]).toContain(reason);
    }
  });

  it("are needed for a name frooky doesn't know: one warning per module names them all and skips their hooks", () => {
    const hooks = normalize([
      { symbol: "draw", params: [["GLfloat", "x"], "int"] },
      { symbol: "color", params: ["GLenum", "const GLfloat"], returns: "GLint" },
      { symbol: "known", params: ["int", "Unknown *", "struct point &", "uint8_t"], returns: "void" },
      "plain",
    ]);

    expect(hooks.map((hook) => hook.symbol)).toEqual(["known", "plain"]);
    expect(warnings()).toEqual([
      "Skipping draw, color of libapp.so: frooky doesn't know the types GLfloat, GLenum, GLint, so it can't tell where the values are. Say what they stand for at the top of the hook file: 'types: { GLfloat: ..., GLenum: ..., GLint: ... }'. Use a basic type, e.g. int, unsigned int, float, double or void *. A struct passed by value can't be decoded: leave it and the parameters after it out.",
    ]);
  });

  it("can be a name without its type's brackets, which the warning tells", () => {
    expect(
      normalize([
        { symbol: "close", params: ["int", "fd"] },
        { symbol: "unlink", params: ["const char *", "path"] },
        { symbol: "draw", params: [["int", "x"], "GLenum"] },
      ]),
    ).toEqual([]);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain(
      "frooky doesn't know the types fd, path, GLenum, so it can't tell where the values are. If 'fd' is the name of the parameter, write 'params: [[int, fd]]'. If 'path' is the name of the parameter, write 'params: [[\"const char *\", path]]'. Otherwise, say what they stand for at the top of the hook file: 'types: { fd: ..., path: ..., GLenum: ... }'.",
    );
  });

  it("must stand for a type frooky knows", () => {
    expect(normalize([{ symbol: "f", params: ["Id", "long double"] }], { Id: "Handle" })).toEqual([]);
    expect(warnings()).toEqual([
      "Skipping f of libapp.so: frooky doesn't know the type long double, so it can't tell where the values are. Say what it stands for at the top of the hook file: 'types: { long double: ... }'. frooky doesn't know the type in 'types: { Id: Handle }' either. Use a basic type, e.g. int, unsigned int, float, double or void *. A struct passed by value can't be decoded: leave it and the parameters after it out.",
    ]);
  });

  it("don't help for a struct that a function takes or returns by value, which the warning tells", () => {
    const types: InputFrookyConfig["types"] = { "struct point": { fields: [["int", "x"]] }, Point: "struct point" };

    expect(normalize([{ symbol: "f", params: ["Point", "int"], returns: "struct point" }], types)).toEqual([]);
    expect(warnings()[0]).toContain("Skipping f of libapp.so: the function takes or returns Point, struct point by value. Use a basic type");
  });

  it("that a skipped hook lacks are the reason in its record", () => {
    const types: InputFrookyConfig["types"] = { "struct point": { fields: [["int", "x"]] }, Id: "Handle" };
    const { skipped } = collectSkippedHooks(() =>
      normalize(
        [
          { symbol: "draw", params: [["GLfloat", "x"], "int", "GLenum"], returns: "GLfloat" },
          { offset: "0x1a2b4", params: ["struct point"], returns: "Id" },
          { symbol: "known", params: ["int"] },
        ],
        types,
      ),
    );

    expect(skipped).toEqual([
      {
        kind: "native",
        target: { module: "libapp.so", symbol: "draw" },
        reason: "frooky doesn't know the type GLfloat, frooky doesn't know the type GLenum",
      },
      {
        kind: "native",
        target: { module: "libapp.so", offset: "0x1a2b4" },
        reason: "it takes or returns struct point by value, frooky doesn't know the type Handle",
      },
    ]);
  });

  it("win over the C type that the registry has for a name, e.g. of an enum", () => {
    const registry = registryWith({ enumType: (name) => (name === "LAPolicy" ? "int64" : undefined) });
    const normalizeWith = (types?: InputFrookyConfig["types"]) =>
      normalize([{ symbol: "f", params: ["LAPolicy", "LAPolicy *"], returns: "const LAPolicy" }], types, registry).map(({ params, returns }) =>
        [...params!, returns!].map(({ cType }) => cType),
      );

    expect(normalizeWith()).toEqual([["int64", "int64 *", "int64"]]);
    expect(normalizeWith({ LAPolicy: "int" })).toEqual([["int", "int *", "int"]]);
    expect(warnings()).toEqual([]);
  });

  it("aren't needed for an object of the platform", () => {
    const registry = registryWith({ objects: { isType: (type) => type.startsWith("CF"), ruleFor: () => ({ decoder: "reference" }) } });
    expect(normalize([{ symbol: "f", params: ["CFStringRef"] }], undefined, registry)).toHaveLength(1);
    expect(warnings()).toEqual([]);
  });

  it("give an object all entries, as only the running app knows its class and those of the objects in it", () => {
    const registry = registryWith({
      objects: { isType: (type) => type.startsWith("CF"), ruleFor: () => ({ decoder: "reference" }), runtimeType: () => () => "NSData" },
    });
    const [hook] = normalize([{ symbol: "f", params: ["CFDictionaryRef"] }], { NSData: { decoder: "hex" } }, registry);
    expect(hook.params![0].settingsByType).toEqual({ NSData: { decoder: "hex" } });
  });

  it("stay with a hook without params or returns, as frooky may know the function", () => {
    const hook = { symbol: "open", module: "libapp.so", hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS };

    expect(normalize(["open"])).toEqual([hook]);
    expect(normalize(["open"], { mode_t: "int" })).toEqual([{ ...hook, types: { definitions: { mode_t: "int" }, settings: {} } }]);
  });
});
