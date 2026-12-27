// Part of build.js, not of the agent: keeps the large integers of `set` and of constants exact, as
// frooky/runner/set_values.py does on the host, which explains it.
// tests/host/unit/runner/test_set_values.py compares the two.

import { CORE_SCHEMA, intCoreTag, load } from "js-yaml";

const NAMED_VALUES = ["constant", "bitmask"];

const exactIntTag = {
  ...intCoreTag,
  resolve(source, ...args) {
    const value = intCoreTag.resolve(source, ...args);
    if (typeof value !== "number" || Number.isSafeInteger(value)) return value;
    const digits = BigInt(source.replace(/^[-+]/, ""));
    return source.startsWith("-") ? -digits : digits;
  },
};

function markLargeIntegers(value, isExactKey, isExact = false, parent = "") {
  if (typeof value === "bigint") return isExact ? { $integer: value.toString() } : Number(value);
  if (Array.isArray(value)) return value.map((item) => markLargeIntegers(item, isExactKey, isExact));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, markLargeIntegers(item, isExactKey, isExact || isExactKey(key, parent), key)]),
  );
}

const isSet = (key, parent) => key === "set" && !NAMED_VALUES.includes(parent);
const isSetOrConstants = (key, parent) => isSet(key, parent) || (parent === "decoder" && NAMED_VALUES.includes(key));

// `exactConstants` is for the agent only, as a constant is a number in the schema and in the type of a hook file.
export function loadYaml(content, { exactConstants = false } = {}) {
  const config = load(content, { schema: CORE_SCHEMA.withTags(exactIntTag) });
  const marked = markLargeIntegers(config, exactConstants ? isSetOrConstants : isSet);
  return config?.metadata ? { ...marked, metadata: markLargeIntegers(config.metadata, () => false) } : marked;
}
