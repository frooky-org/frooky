import { logTypeName } from "../logTypeName";
import type { HookKind, HookTarget } from "../output/frookyOutput";

export type SkippedHook = { kind: HookKind; target: HookTarget; reason: string };

let collected: SkippedHook[] | undefined;

// A hook that frooky doesn't install on purpose. Only recorded while a hook file is being read.
export function reportSkippedHook(skipped: SkippedHook): void {
  collected?.push(skipped);
}

export function collectSkippedHooks<T>(run: () => T): { result: T; skipped: SkippedHook[] } {
  const outer = collected;
  const skipped: SkippedHook[] = (collected = []);
  try {
    return { result: run(), skipped };
  } finally {
    collected = outer;
  }
}

export function describeHookTarget(target: HookTarget): string {
  const { javaClass, objcClass, swiftType, module, method, symbol, offset } = target as Partial<Record<(typeof TARGET_KEYS)[number], string>>;
  const owner = javaClass ?? objcClass ?? swiftType;
  return owner === undefined ? `${module}!${symbol ?? offset}` : `${owner}.${method}`;
}

const TARGET_KEYS = ["javaClass", "objcClass", "swiftType", "module", "method", "symbol", "offset"] as const;

// The fields of a hook declaration that name what it hooks, which can be a pattern.
export function declaredTargetFields(kind: HookKind, declaration: unknown): HookTarget {
  const declared = declaration as Record<string, unknown>;
  const target: Record<string, unknown> = {};
  for (const key of TARGET_KEYS) {
    if (declared[key] !== undefined) target[key] = declared[key];
  }
  const params = declared.params as { type: string }[] | undefined;
  // Only in these kinds do the parameters choose the overload.
  if ((kind === "java" || kind === "swift") && Array.isArray(params)) target.params = params.map((param) => logTypeName(param.type));
  return target as unknown as HookTarget;
}
