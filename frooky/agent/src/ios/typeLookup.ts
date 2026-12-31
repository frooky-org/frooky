import { moduleRegistry } from "../shared/gum/moduleRegistry";
import type { LaterHooks, Resolution } from "../shared/hook/hookManager";
import { watchLookup } from "../shared/hook/watchLookup";
import { loadedClasses } from "./loadedClasses";

export type TypeLookup<TType, THook> = {
  indices: number[];
  // Whether later modules can have more types that match.
  keepMatching: () => boolean;
  find: (addedModules?: readonly Module[]) => Map<string, TType>;
  hooksFor: (index: number, types: TType[]) => THook[];
  warnNoHooks: (index: number, types: TType[]) => void;
  install: (hooks: THook[]) => number;
  laterHooks?: LaterHooks<THook[]>;
  afterModuleLoad?: () => void;
};

// Unloaded types stay Waiting until a module load brings them; patterns keep matching later loads via laterHooks.
export function lookUpTypes<TType, THook>(lookup: TypeLookup<TType, THook>): Resolution<THook[] | null>[] {
  const { indices, keepMatching, find, hooksFor, warnNoHooks, install, laterHooks, afterModuleLoad } = lookup;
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
    keepMatching,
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
    // On the thread that loads the bundle, before the app uses it.
    installFirstLate: true,
    laterHooks,
    subscribe: ({ onFound, markWaiting }) => {
      markWaiting();
      return loadedClasses.onLoaded((addedModules) => {
        const types = takeNewTypes(addedModules);
        if (types.length === 0) return;
        try {
          onFound(types);
        } finally {
          afterModuleLoad?.();
        }
      });
    },
  });
}
