import { byAddress, cached, cachedByObject, lazy, LimitedMap } from "./cache";

describe("LimitedMap", () => {
  it("drops its oldest entry for a new one, but none for a key that it has", () => {
    const map = new LimitedMap<string, number>(2);
    map.set("a", 1).set("b", 2).set("b", 3);
    expect([...map]).toEqual([
      ["a", 1],
      ["b", 3],
    ]);

    map.set("c", 4);

    expect([...map]).toEqual([
      ["b", 3],
      ["c", 4],
    ]);
  });
});

describe("cached()", () => {
  // Gives what it has created so far as the value, and notes each key.
  function noting(created: string[]): (key: string) => string {
    return (key) => `${key}${created.push(key)}`;
  }

  it("creates the value of a key once, also if it is undefined, null or false", () => {
    for (const value of [undefined, null, false, 0, "text"]) {
      const create = fn((_key: string) => value);
      const get = cached(create);

      expect([get("a"), get("a"), get("b"), get("a")]).toEqual([value, value, value, value]);
      expect(create.mock.calls.map(([key]) => key)).toEqual(["a", "b"]);
    }
  });

  it("doesn't keep an error", () => {
    let isLoaded = false;
    const get = cached((name) => {
      if (!isLoaded) throw new Error(`no ${name}`);
      return `${name} found`;
    });

    expect(() => get("class")).toThrow("no class");
    isLoaded = true;

    expect(get("class")).toBe("class found");
  });

  it("tells keys apart by what keyOf gives", () => {
    const create = fn((address: NativePointer) => address.toInt32() * 2);
    const get = cached(create, byAddress);

    expect([get(ptr(4)), get(ptr(4)), get(ptr(5))]).toEqual([8, 8, 10]);
    expect(create.mock.calls.length).toBe(2);
  });

  it("drops the oldest value for a new one", () => {
    const created: string[] = [];
    const get = cached(noting(created), { maxEntries: 2 });

    for (const key of ["a", "b", "a", "c", "b", "a"]) get(key);

    // `c` took the place of `a`, and `a` then the one of `b`.
    expect(created).toEqual(["a", "b", "c", "a"]);
    expect([get.peek("a"), get.peek("b"), get.peek("c")]).toEqual(["a4", undefined, "c3"]);
  });

  it("shows with peek() whether a value is there, without creating it", () => {
    const create = fn((key: string) => key.length);
    const get = cached(create, { keyOf: (key: string) => key.toLowerCase() });

    expect(get.peek("Name")).toBeUndefined();
    get("name");

    expect(get.peek("Name")).toBe(4);
    expect(create.mock.calls.length).toBe(1);
  });

  it("drops all values with clear(), or only the stale ones", () => {
    const created: string[] = [];
    const get = cached(noting(created), { maxEntries: 5 });
    for (const key of ["a", "b", "c"]) get(key);

    get.clear((value) => value.startsWith("b"));
    expect(["a", "b", "c"].map(get.peek)).toEqual(["a1", undefined, "c3"]);

    get.clear();
    expect(["a", "b", "c"].map(get.peek)).toEqual([undefined, undefined, undefined]);
  });

  it("gives everyone the same value if it is created twice at the same time", () => {
    // As another thread does while the first one is in a call of native code.
    let other: object | undefined;
    const get = cached((_key): object => {
      if (!other) {
        other = {};
        other = get("key");
      }
      return {};
    });

    const first = get("key");

    expect(first).toBe(other!);
    expect(get("key")).toBe(first);
  });

  it("doesn't keep a value that was being created when it was cleared", () => {
    let state = "before";
    const get = cached((_key) => {
      const value = state;
      if (state === "before") {
        state = "after";
        get.clear();
      }
      return value;
    });

    expect([get("key"), get("key")]).toEqual(["before", "after"]);
  });
});

describe("cachedByObject()", () => {
  it("creates the value of an object once, also if it is undefined", () => {
    const [a, b] = [{ name: "a" }, { name: "b" }];
    const create = fn(({ name }: { name: string }) => (name === "a" ? undefined : name));
    const get = cachedByObject(create);

    expect([get(a), get(a), get(b), get(b), get({ name: "b" })]).toEqual([undefined, undefined, "b", "b", "b"]);
    expect(create.mock.calls.length).toBe(3);
  });

  it("doesn't keep an error", () => {
    let isReady = false;
    const get = cachedByObject((_object: object) => {
      if (!isReady) throw new Error("not ready");
      return "ready";
    });
    const object = {};

    expect(() => get(object)).toThrow("not ready");
    isReady = true;

    expect(get(object)).toBe("ready");
  });
});

describe("lazy()", () => {
  it("creates its value with the first call, also if it is undefined or null", () => {
    for (const value of [undefined, null, "text"]) {
      const create = fn(() => value);
      const get = lazy(create);
      expect(create.mock.calls.length).toBe(0);

      expect([get(), get()]).toEqual([value, value]);
      expect(create.mock.calls.length).toBe(1);
    }
  });

  it("doesn't keep an error", () => {
    let isLoaded = false;
    const get = lazy(() => {
      if (!isLoaded) throw new Error("not loaded");
      return "loaded";
    });

    expect(get).toThrow("not loaded");
    isLoaded = true;

    expect(get()).toBe("loaded");
  });
});
