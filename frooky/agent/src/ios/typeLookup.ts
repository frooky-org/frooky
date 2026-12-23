import { moduleRegistry } from "../shared/gum/moduleRegistry";
import type { LaterHooks, Resolution } from "../shared/hook/hookManager";
import { watchLookup } from "../shared/hook/watchLookup";

// The module observer fires while dyld maps a module, before the Objective-C and Swift runtimes register its classes.
const SETTLE_MS = 50;

export type TypeLookup<TType, THook> = {
  indices: number[];
  isPattern: boolean;
  find: (addedModules?: readonly Module[]) => Map<string, TType>;
  hooksFor: (index: number, types: TType[]) => THook[];
  warnNoHooks: (index: number, types: TType[]) => void;
  install: (hooks: THook[]) => number;
  laterHooks?: LaterHooks<THook[]>;
  afterModuleLoad?: () => void;
};

// Unloaded types stay Waiting until a module load brings them; patterns keep matching later loads via laterHooks.
export function lookUpTypes<TType, THook>(lookup: TypeLookup<TType, THook>): Resolution<THook[] | null>[] {
  const { indices, isPattern, find, hooksFor, warnNoHooks, install, laterHooks, afterModuleLoad } = lookup;
  const seen = new Set<string>();
  const takeNewTypes = (addedModules?: readonly Module[]): TType[] => {
    const types: TType[] = [];
    for (const [key, type] of find(addedModules)) {
      if (seen.has(key)) continue;
      seen.add(key);
      types.push(type);
    }
    return types;
  };
  const hooked = new Set<number>();

  return watchLookup<TType[], THook>({
    indices,
    keepMatching: isPattern,
    findNow: () => {
      moduleRegistry.ensureObserved();
      const first = takeNewTypes();
      return first.length > 0 ? first : null;
    },
    hooksFor: (index, types) => {
      const hooks = hooksFor(index, types);
      if (hooks.length > 0) hooked.add(index);
      // The types of a later module often lack the method, e.g. subclasses that only inherit it.
      else if (!hooked.has(index)) warnNoHooks(index, types);
      return hooks.length > 0 ? hooks : null;
    },
    install,
    laterHooks,
    subscribe: ({ onFound, markWaiting }) => {
      markWaiting();
      return moduleRegistry.onLoadSettled((addedModules) => {
        const types = takeNewTypes(addedModules);
        if (types.length === 0) return;
        try {
          onFound(types);
        } finally {
          afterModuleLoad?.();
        }
      }, SETTLE_MS);
    },
  });
}
