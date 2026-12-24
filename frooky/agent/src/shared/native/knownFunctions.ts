import type { BaseDecoderSettings, TableDecoderName } from "../frookySettings";
import type { NativeHookDeclaration } from "../hook/hookDeclaration";
import type { InputParam, InputValue, NativeValueType } from "../inputParsing/inputDecodableTypes";
import { normalizeInputParams, normalizeInputReturn } from "../inputParsing/inputDecodableTypes";
import type { InputNativeDecoder, InputReturnSettings } from "../inputParsing/inputSettings";
import { compileNamePattern } from "../namePattern";

type TableDecoder = InputNativeDecoder | TableDecoderName;
type KnownFunction = {
  params: InputParam<NativeValueType, TableDecoder>[];
  returns?: InputValue<NativeValueType, InputReturnSettings<TableDecoder> & { errno?: boolean }>;
};

export type KnownLibrary = {
  // Without it, the functions are known in every module, e.g. the OpenSSL an app ships under its own name.
  modules?: string[];
  functions: Record<string, KnownFunction>;
  // What the names of their types stand for, e.g. `mode_t`.
  types?: Record<string, string>;
};

export const typesOfFunctions = (libraries: readonly KnownLibrary[]): Record<string, string> =>
  Object.assign({}, ...libraries.map(({ types }) => types));

export type KnownDeclaration = Pick<NativeHookDeclaration, "params" | "returns">;

function findKnownFunction(libraries: readonly KnownLibrary[], moduleName: string, symbol: string): KnownFunction | undefined {
  return libraries.find(
    ({ modules, functions }) =>
      Object.hasOwn(functions, symbol) && (modules === undefined || modules.some((pattern) => compileNamePattern(pattern).test(moduleName))),
  )?.functions[symbol];
}

export function knownDeclaration(
  libraries: readonly KnownLibrary[],
  moduleName: string,
  symbol: string,
  decoderSettings: BaseDecoderSettings,
): KnownDeclaration | undefined {
  const known = findKnownFunction(libraries, moduleName, symbol);
  if (!known) return undefined;
  const author = "registry";
  return {
    params: normalizeInputParams(known.params, decoderSettings).map((param) => ({ ...param, author })),
    ...(known.returns && { returns: { ...normalizeInputReturn(known.returns, decoderSettings), author } }),
  };
}

export function describeKnownFunction(symbol: string, { params, returns }: KnownDeclaration): string {
  const declare = (type: string, name = "") => `${type}${type.endsWith("*") || !name ? "" : " "}${name}`;
  return `${declare(returns?.type ?? "void", symbol)}(${(params ?? []).map(({ type, name }) => declare(type, name)).join(", ")})`;
}
