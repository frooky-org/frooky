import type { BaseDecoderSettings } from "../frookySettings";
import type { NativeHookDeclaration } from "../hook/hookDeclaration";
import { normalizeInputParams, normalizeInputReturn } from "../inputParsing/inputDecodableTypes";
import type { InputNativeHookBase } from "../inputParsing/inputNativeHookCollection";
import { compileNamePattern } from "../namePattern";

type KnownFunction = Required<Pick<InputNativeHookBase, "params">> & Pick<InputNativeHookBase, "returns">;

export type KnownLibrary = {
  // Without it, the functions are known in every module, e.g. the OpenSSL an app ships under its own name.
  modules?: string[];
  functions: Record<string, KnownFunction>;
};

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
