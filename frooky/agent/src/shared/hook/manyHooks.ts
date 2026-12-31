import { logger } from "../logger";
import { fromSource } from "../utils";

export type HookCounts = { hooks: number; inherited: number; overriding: number };

// Of one declaration, from which the app can get slow.
const MANY_HOOKS = 100;

const countsOfDeclaration = new WeakMap<object, HookCounts>();

// Warns once about a declaration with many hooks. Each lookup adds those that it has found. `overriding` are the ones in subclasses
// and implementations.
export function warnAboutManyHooks(declaration: object, target: string, found: HookCounts, onlyTheApp: string, source?: string): void {
  const { hooks: before, inherited, overriding } = countsOfDeclaration.get(declaration) ?? { hooks: 0, inherited: 0, overriding: 0 };
  const counts = { hooks: before + found.hooks, inherited: inherited + found.inherited, overriding: overriding + found.overriding };
  countsOfDeclaration.set(declaration, counts);
  if (before > MANY_HOOKS || counts.hooks <= MANY_HOOKS) return;
  const parts = [
    ...(counts.inherited > 0 ? [`${counts.inherited} of them inherited`] : []),
    ...(counts.overriding > 0 ? [`${counts.overriding} of them in subclasses or implementations`] : []),
  ];
  const advice = counts.overriding > counts.inherited ? onlyTheApp : "name the methods that you need";
  logger.warn(
    `${[`'${target}' hooks ${counts.hooks} methods`, ...parts].join(", ")}. That many can slow the app down: ${advice}${fromSource(source)}`,
  );
}
