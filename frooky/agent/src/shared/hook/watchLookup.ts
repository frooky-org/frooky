import type { LaterHooks, Resolution, Waiting } from "./hookManager";

export type LookupHandlers<TFound> = {
  onFound: (found: TFound) => void;
  markWaiting: () => void;
};

export type WatchLookup<TFound, THook> = {
  indices: readonly number[];
  // Asked once something is found.
  keepMatching: () => boolean;
  findNow: () => TFound | null;
  hooksFor: (index: number, found: TFound) => THook[] | null;
  keepWaiting?: (index: number, found: TFound) => boolean;
  // What a waiting declaration waits for, if not for what the hook file names.
  waitsFor?: (index: number) => string | undefined;
  install: (hooks: THook[]) => number;
  installFirstLate?: boolean;
  laterHooks?: LaterHooks<THook[]>;
  subscribe: (handlers: LookupHandlers<TFound>) => () => void;
};

export function cancelWhenAllRemoved(indices: readonly number[], laterHooks: LaterHooks<any> | undefined, cancel: () => void): void {
  if (!laterHooks || indices.length === 0) return;
  const remaining = new Set(indices);
  for (const index of indices) {
    laterHooks.onRemoved(index, () => {
      if (remaining.delete(index) && remaining.size === 0) cancel();
    });
  }
}

export function watchLookup<TFound, THook>(lookup: WatchLookup<TFound, THook>): Resolution<THook[] | null>[] {
  const { indices, keepMatching, findNow, hooksFor, keepWaiting, waitsFor, install, installFirstLate = false, laterHooks, subscribe } = lookup;
  const wanted = (index: number) => !laterHooks || laterHooks.wanted(index);
  const installLater = (index: number, found: TFound) => {
    const hooks = hooksFor(index, found);
    if (!hooks) return;
    const hookedCount = install(hooks);
    laterHooks!.installed(index, hooks, hookedCount);
  };

  const first = findNow();
  if (first !== null) {
    const initial = indices.map((index) => (wanted(index) ? hooksFor(index, first) : null));
    if (keepMatching() && laterHooks) {
      let stopped = false;
      let stop: () => void = () => {};
      const stopOnce = () => {
        if (stopped) return;
        stopped = true;
        stop();
      };
      stop = subscribe({
        onFound: (found) => {
          if (!indices.some(wanted)) {
            stopOnce();
            return;
          }
          for (const index of indices.filter(wanted)) installLater(index, found);
        },
        markWaiting: () => {},
      });
      if (stopped) stop();
      cancelWhenAllRemoved(indices, laterHooks, stopOnce);
    }
    return initial;
  }

  type PendingSlot = {
    resolveInitial?: (value: THook[] | null | Waiting<THook[] | null>) => void;
    resolveWaiting?: (value: THook[] | null) => void;
    reject?: (reason: unknown) => void;
  };
  const slots: PendingSlot[] = indices.map(() => ({}));
  const resolutions = slots.map(
    (slot) =>
      new Promise<THook[] | null | Waiting<THook[] | null>>((resolve, reject) => {
        slot.resolveInitial = resolve;
        slot.reject = reject;
      }),
  );
  const settledSlots = new Set<number>();
  let waitingMarked = false;
  let stopped = false;
  let stop: () => void = () => {};
  const stopOnce = () => {
    if (stopped) return;
    stopped = true;
    stop();
  };
  const markWaiting = () => {
    if (waitingMarked || settledSlots.size === slots.length) return;
    waitingMarked = true;
    for (let i = 0; i < slots.length; i++) {
      if (settledSlots.has(i)) continue;
      const slot = slots[i];
      const resolveOuter = slot.resolveInitial;
      if (!resolveOuter) continue;
      slot.resolveInitial = undefined;
      const waiting = new Promise<THook[] | null>((resolve, reject) => {
        slot.resolveWaiting = resolve;
        slot.reject = reject;
      });
      resolveOuter({ waiting, waitsFor: waitsFor?.(indices[i]) });
    }
  };
  stop = subscribe({
    onFound: (found) => {
      if (!indices.some(wanted) && settledSlots.size === slots.length) {
        stopOnce();
        return;
      }
      indices.forEach((index, i) => {
        if (settledSlots.has(i)) {
          if (laterHooks && wanted(index)) installLater(index, found);
          return;
        }
        const slot = slots[i];
        try {
          const isWanted = wanted(index);
          const hooks = isWanted ? hooksFor(index, found) : null;
          if (isWanted && !hooks && keepWaiting?.(index, found)) return;
          settledSlots.add(i);
          const resolve = slot.resolveInitial ?? slot.resolveWaiting;
          slot.resolveInitial = slot.resolveWaiting = slot.reject = undefined;
          // Without `laterHooks`, the hooks are only looked up.
          if (hooks && installFirstLate && laterHooks) install(hooks);
          resolve?.(hooks);
        } catch (e) {
          settledSlots.add(i);
          const { reject } = slot;
          slot.resolveInitial = slot.resolveWaiting = slot.reject = undefined;
          reject?.(e);
        }
      });
      if (settledSlots.size === slots.length && (!keepMatching() || !laterHooks)) stopOnce();
    },
    markWaiting,
  });
  if (stopped) stop();
  cancelWhenAllRemoved(indices, laterHooks, () => {
    stopOnce();
    markWaiting();
  });
  return resolutions;
}
