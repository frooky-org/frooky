export type ActiveSameHookCall<THook, TInstance = undefined> = {
  threadId: number;
  hook: THook;
  instance?: TInstance;
  sp?: NativePointer;
  released?: boolean;
};

// Suppresses re-entrant inner calls to another overload or `super` of the same hook declaration and method name on the
// same thread (and, for instance methods, the same receiver).
export class SameHookCalls<THook, TInstance = undefined> {
  private installedCount = 0;
  private readonly activeByThread = new Map<number, ActiveSameHookCall<THook, TInstance>[]>();

  constructor(
    private readonly sameInstance?: (kept: TInstance, current: TInstance) => boolean,
    private readonly retainInstance?: (current: TInstance) => TInstance,
    private readonly releaseInstance?: (kept: TInstance) => void,
  ) {}

  addHook(): void {
    this.installedCount++;
  }

  removeHook(): void {
    if (this.installedCount > 0) this.installedCount--;
  }

  get canDelegate(): boolean {
    return this.installedCount > 1;
  }

  isSuppressed(threadId: number, hook: THook, instance?: TInstance, sp?: NativePointer): boolean {
    if (this.installedCount <= 1) return false;
    const active = this.activeByThread.get(threadId);
    if (!active) return false;
    if (sp && !sp.isNull()) {
      this.evictUnwound(threadId, active, sp);
      if (active.length === 0) return false;
    }
    for (let i = active.length - 1; i >= 0; i--) {
      const entry = active[i];
      if (entry.hook === hook) continue;
      if (!this.sameInstance || instance === undefined || entry.instance === undefined) return true;
      if (this.sameInstance(entry.instance, instance)) return true;
    }
    return false;
  }

  enter(threadId: number, hook: THook, instance?: TInstance, sp?: NativePointer): ActiveSameHookCall<THook, TInstance> | undefined {
    if (this.installedCount <= 1) return undefined;
    let active = this.activeByThread.get(threadId);
    if (active && sp && !sp.isNull()) {
      this.evictUnwound(threadId, active, sp);
      active = this.activeByThread.get(threadId);
    }
    const kept = instance !== undefined && this.retainInstance ? this.retainInstance(instance) : instance;
    const entry: ActiveSameHookCall<THook, TInstance> = {
      threadId,
      hook,
      ...(kept !== undefined && { instance: kept }),
      ...(sp && !sp.isNull() && { sp }),
    };
    if (!active) this.activeByThread.set(threadId, [entry]);
    else active.push(entry);
    return entry;
  }

  leave(entry: ActiveSameHookCall<THook, TInstance>): void {
    if (entry.released) return;
    entry.released = true;
    const current = this.activeByThread.get(entry.threadId);
    if (current) {
      if (current.at(-1) === entry) {
        current.pop();
      } else {
        const index = current.lastIndexOf(entry);
        if (index !== -1) current.splice(index, 1);
      }
      if (current.length === 0) this.activeByThread.delete(entry.threadId);
    }
    if (entry.instance !== undefined) this.releaseInstance?.(entry.instance);
  }

  // Optimized code jumps to `super` if this is the last thing that a method does, which doesn't change the stack pointer.
  private evictUnwound(threadId: number, active: ActiveSameHookCall<THook, TInstance>[], sp: NativePointer): void {
    for (let i = active.length - 1; i >= 0; i--) {
      const entrySp = active[i].sp;
      if (!entrySp || sp.compare(entrySp) <= 0) continue;
      const [evicted] = active.splice(i, 1);
      evicted.released = true;
      if (evicted.instance !== undefined) this.releaseInstance?.(evicted.instance);
    }
    if (active.length === 0) this.activeByThread.delete(threadId);
  }
}

export function sameHookCallsOf<TDeclaration extends object, THook, TInstance = undefined>(
  groups: WeakMap<TDeclaration, Map<string, SameHookCalls<THook, TInstance>>>,
  declaration: TDeclaration,
  key: string,
  create: () => SameHookCalls<THook, TInstance>,
): SameHookCalls<THook, TInstance> {
  let byKey = groups.get(declaration);
  if (!byKey) {
    byKey = new Map();
    groups.set(declaration, byKey);
  }
  let group = byKey.get(key);
  if (!group) {
    group = create();
    byKey.set(key, group);
  }
  return group;
}
