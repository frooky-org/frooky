// What hooks need again and again is created once and kept. An error isn't: the next call tries again.

// Drops its oldest entry for a new one, for keys of which an app can have any number, e.g. addresses and threads.
export class LimitedMap<K, V> extends Map<K, V> {
  constructor(private readonly maxEntries: number) {
    super();
  }

  override set(key: K, value: V): this {
    if (this.size >= this.maxEntries && !this.has(key)) this.delete(this.keys().next().value!);
    return super.set(key, value);
  }
}

export type Cached<K, V> = ((key: K) => V) & {
  // The value if it is there already.
  peek(key: K): V | undefined;
  // Without `isStale`, all values.
  clear(isStale?: (value: V) => boolean): void;
};

type Limit = { maxEntries?: number };

// For an address, e.g. of a class. toString() takes less time than String().
export const byAddress = { keyOf: (pointer: NativePointer): string => pointer.toString() };

// One value per key. `keyOf` tells keys apart that aren't text.
export function cached<V>(create: (key: string) => V, options?: Limit): Cached<string, V>;
export function cached<K, V>(create: (key: K) => V, options: Limit & { keyOf: (key: K) => string }): Cached<K, V>;
export function cached<K, V>(create: (key: K) => V, { keyOf, maxEntries }: Limit & { keyOf?: (key: K) => string } = {}): Cached<K, V> {
  const newMap = () => (maxEntries === undefined ? new Map<unknown, V>() : new LimitedMap<unknown, V>(maxEntries));
  let values = newMap();
  const get = (key: K): V => {
    const known = values;
    const id = keyOf ? keyOf(key) : key;
    const value = known.get(id);
    if (value !== undefined || known.has(id)) return value!;
    const created = create(key);
    // Calls of native code release the JS lock, so another thread can have created it too. All threads get the same one.
    if (!known.has(id)) known.set(id, created);
    return known.get(id)!;
  };
  return Object.assign(get, {
    peek: (key: K) => values.get(keyOf ? keyOf(key) : key),
    clear: (isStale: (value: V) => boolean = () => true) => {
      // Not the same map, so that a value isn't kept which a thread began to create before.
      const old = values;
      values = newMap();
      for (const [id, value] of old) if (!isStale(value)) values.set(id, value);
    },
  });
}

// One value per object, which goes away with it.
export function cachedByObject<K extends object, V>(create: (object: K) => V): (object: K) => V {
  const values = new WeakMap<K, V>();
  return (object) => {
    const value = values.get(object);
    if (value !== undefined || values.has(object)) return value!;
    const created = create(object);
    if (!values.has(object)) values.set(object, created);
    return values.get(object)!;
  };
}

// One value, created with the first call: for one that is expensive and not always needed, or that can't be created when the script
// loads, e.g. as it needs Java or a library that comes later. Everything else is a constant, which is used without a function call.
export function lazy<V>(create: () => V): () => V {
  let known: { value: V } | undefined;
  return () => {
    if (!known) {
      const value = create();
      known ??= { value };
    }
    return known.value;
  };
}
