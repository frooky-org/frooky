import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_DECODER_SETTINGS, DEFAULT_FROOKY_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../shared/defaultValues";
import type { InputFrookyConfig } from "../shared/frookyConfig";
import type { NativeHookDeclaration } from "../shared/hook/hookDeclaration";
import { normalizeKindHooks } from "../shared/hook/hookKind";
import type { InputNativeHook } from "../shared/inputParsing/inputNativeHookCollection";
import { logger } from "../shared/logger";
import { NativeDecoderResolver } from "./decoders/nativeDecoderResolver";
import { nativeHookKind } from "./nativeHookKind";
import { resolveNamedTypes } from "./decoders/nativeTypeResolver";

describe("types of a hook file", () => {
  let warnSpy: Mock;

  beforeEach(() => {
    warnSpy = spyOn(logger, "warn");
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  const warnings = () => warnSpy.mock.calls.map(([message]) => String(message));

  function normalize(
    hooks: InputNativeHook[],
    types?: InputFrookyConfig["types"],
    isPlatformType?: (type: string) => boolean,
  ): NativeHookDeclaration[] {
    const kind = nativeHookKind({ build: () => ({ javaStackTrace: [], nativeStackTrace: [] }) }, "android", { isPlatformType });
    return normalizeKindHooks(kind, { types, hookCollections: [{ module: "libapp.so", hooks }] }, DEFAULT_FROOKY_SETTINGS, "hooks.yaml");
  }

  const cTypes = (type: string, types: InputFrookyConfig["types"]) =>
    normalize([{ symbol: "f", params: [type], returns: type }], types).map(({ params, returns }) => [
      params![0].type,
      params![0].cType,
      returns!.cType,
    ]);

  it("keep the name and give the type it stands for, also in pointers", () => {
    const types = { GLfloat: "float", Text: "char *", "enum color": "int", "gl::Id": "unsigned int" };

    expect(cTypes("GLfloat", types)).toEqual([["GLfloat", "float", "float"]]);
    expect(cTypes("const GLfloat *", types)).toEqual([["const GLfloat *", "float*", "float*"]]);
    expect(cTypes("GLfloat[4]", types)).toEqual([["GLfloat[4]", "float[4]", "float[4]"]]);
    expect(cTypes("Text *", types)).toEqual([["Text *", "char **", "char **"]]);
    expect(cTypes("enum  color", types)).toEqual([["enum  color", "int", "int"]]);
    expect(cTypes("gl::Id", types)).toEqual([["gl::Id", "unsigned int", "unsigned int"]]);
    expect(warnings()).toEqual([]);
  });

  it("win over a type frooky knows by another spelling, but keep UTF-16 pointers readable", () => {
    expect(cTypes("BOOL", { BOOL: "int" })).toEqual([["BOOL", "int", "int"]]);
    expect(cTypes("char16_t *", { char16_t: "uint16_t" })).toEqual([["char16_t *", undefined, undefined]]);
    expect(cTypes("int", { GLfloat: "float" })).toEqual([["int", undefined, undefined]]);
  });

  it("give a pointer to a struct the definitions that the struct and its fields use, and no others", () => {
    const point = { fields: [["coordinate_t", "x"] as [string, string]] };
    const line = { fields: [["struct point", "from"] as [string, string], ["struct line *", "next"] as [string, string]] };
    const types = { coordinate_t: "int", "struct point": point, "struct line": line, GLfloat: "float" };
    const [hook] = normalize(
      [
        {
          symbol: "f",
          params: [
            ["const struct line *", "line"],
            ["GLfloat", "width"],
          ],
          returns: "struct point *",
        },
      ],
      types,
    );

    expect(hook.params![0].types).toEqual({ coordinate_t: "int", "struct point": point, "struct line": line });
    expect(hook.params![0].cType).toBeUndefined();
    expect(hook.params![1].types).toBeUndefined();
    expect(hook.returns!.types).toEqual({ coordinate_t: "int", "struct point": point });
    expect(warnings()).toEqual([]);
  });

  it("skip a hook with a struct that frooky can't lay out, and name the field", () => {
    const types = {
      "struct broken": { fields: [["wide_t", "value"] as [string, string]] },
      "struct fine": { fields: [["int", "value"] as [string, string]] },
    };
    const hooks = normalize(
      [
        { symbol: "broken", params: [["struct broken *", "value"]] },
        { symbol: "fine", params: [["struct fine *", "value"]] },
      ],
      types,
    );

    expect(hooks.map(({ symbol }) => symbol)).toEqual(["fine"]);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain("Skipping broken of libapp.so: frooky doesn't know the type 'wide_t' of the field 'value' of 'struct broken'");
  });

  it("decode a value as the type it stands for and show its name", () => {
    const resolver = resolveNamedTypes(NativeDecoderResolver);
    const decode = (type: string, cType: string, value: NativePointer) =>
      resolver.resolveDecoder({ type, cType, name: "x", settings: DEFAULT_DECODER_SETTINGS }).decode(value);

    expect(decode("GLfloat", "float", ptr(0x3fc00000))).toEqual({ type: "GLfloat", name: "x", value: 1.5 });
    expect(decode("pid_t", "int", ptr("0x1234567800003039"))).toEqual({ type: "pid_t", name: "x", value: 12345 });
    expect(decode("Text", "char *", Memory.allocUtf8String("frooky"))).toEqual({ type: "Text", name: "x", value: "frooky" });
  });

  it("are needed for a name frooky doesn't know: one warning per module names them all and skips their hooks", () => {
    const hooks = normalize([
      { symbol: "draw", params: [["GLfloat", "x"], "int"] },
      { symbol: "color", params: ["GLenum", "const GLfloat"], returns: "GLint" },
      { symbol: "known", params: ["int", "Unknown *", "struct point &", "jobject"], returns: "void" },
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
    expect(normalize([{ symbol: "f", params: ["Id", "long double"] }], { Id: "Handle", Handle: "int" })).toEqual([]);
    expect(warnings()).toEqual([
      "Skipping f of libapp.so: frooky doesn't know the type long double, so it can't tell where the values are. Say what it stands for at the top of the hook file: 'types: { long double: ... }'. frooky doesn't know the type in 'types: { Id: Handle }' either. Use a basic type, e.g. int, unsigned int, float, double or void *. A struct passed by value can't be decoded: leave it and the parameters after it out.",
    ]);
  });

  it("win over the C type that the platform has for a name, e.g. of an enum", () => {
    const platformCType = (name: string) => (name === "LAPolicy" ? "int64" : undefined);
    const normalizeWith = (types?: InputFrookyConfig["types"]) => {
      const kind = nativeHookKind({ build: () => ({ javaStackTrace: [], nativeStackTrace: [] }) }, "ios", { platformCType });
      const hooks: InputNativeHook[] = [{ symbol: "f", params: ["LAPolicy", "LAPolicy *"], returns: "const LAPolicy" }];
      return normalizeKindHooks(kind, { types, hookCollections: [{ module: "App", hooks }] }, DEFAULT_FROOKY_SETTINGS, "hooks.yaml").map(
        ({ params, returns }) => [...params!, returns!].map(({ cType }) => cType),
      );
    };

    expect(normalizeWith()).toEqual([["int64", "int64*", "int64"]]);
    expect(normalizeWith({ LAPolicy: "int" })).toEqual([["int", "int*", "int"]]);
    expect(warnings()).toEqual([]);
  });

  it("aren't needed for a type of the platform", () => {
    expect(normalize([{ symbol: "f", params: ["CFStringRef"] }], undefined, (type) => type.startsWith("CF"))).toHaveLength(1);
    expect(warnings()).toEqual([]);
  });

  it("don't change a hook without params and returns", () => {
    expect(normalize(["open"], { int: "float" })).toEqual([
      { symbol: "open", module: "libapp.so", hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS },
    ]);
  });
});
