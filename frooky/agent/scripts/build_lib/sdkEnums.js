// Part of build.js, not of the agent: replaces Apple's enums in a hook file by their names and values, as
// frooky/runner/sdk_enums.py does on the host, which explains it. tests/host/unit/runner/test_sdk_enums.py compares the two.

import fs from "fs";

const DECODERS = ["constant", "bitmask"];

let table;

function loadTable(exactConstants) {
  const markLargeInteger = (_key, value, { source }) => (typeof value === "number" && !Number.isSafeInteger(value) ? { $integer: source } : value);
  const content = fs.readFileSync(new URL("../../../ios-enums.json", import.meta.url), "utf8");
  return JSON.parse(content, exactConstants ? markLargeInteger : undefined);
}

function findEnum(name, onlyApples = false) {
  const parts = name.replace(/\?+$/, "").split(".");
  for (let start = 0; start < Math.min(2, parts.length); start++) {
    const cName = parts.slice(start).join("");
    const candidates = onlyApples && parts.length - start === 1 ? [cName] : [cName, `NS${cName}`];
    const found = candidates.find((candidate) => Object.hasOwn(table.enums, candidate));
    if (found) return found;
  }
  return undefined;
}

// The first constant of each value, see `_constants()` in sdk_enums.py.
function constantsOf(name) {
  const known = new Set();
  return Object.fromEntries(
    Object.entries(table.enums[name]).filter(([, value]) => {
      const key = String(value.$integer ?? value);
      return !known.has(key) && known.add(key);
    }),
  );
}

const typeOf = (param) => (typeof param === "string" ? param : Array.isArray(param) ? param[0] : param.type);

function settingsOf(value) {
  if (Array.isArray(value)) return typeof value.at(-1) === "object" ? value.at(-1) : {};
  if (typeof value !== "object") return {};
  return value.settings ?? ("type" in value ? {} : value);
}

function resolveDecoder(settings, type, isOfIos = true) {
  const { decoder } = settings;
  if (decoder?.fields || decoder?.call) {
    for (const member of [...(decoder.fields ?? []), ...(decoder.call ?? [])]) resolveDecoder(settingsOf(member), "", isOfIos);
    return;
  }
  const isBare = DECODERS.includes(decoder);
  const name = isBare ? decoder : typeof decoder === "object" ? Object.keys(decoder)[0] : undefined;
  const wanted = isBare ? type : decoder?.[name]?.enum;
  if (typeof wanted !== "string") return;
  const found = findEnum(wanted);
  if (!found && isBare && !isOfIos) return;
  if (!found) throw new Error(`'${wanted}' is no enum of Apple's, write its names and values instead, e.g. { ${name}: { NAME: 1 } }`);
  settings.decoder = { [name]: constantsOf(found) };
}

function withDefaultDecoder(param, types) {
  const found = findEnum(typeOf(param), true);
  if (!found || "decoder" in settingsOf(param)) return param;
  if (Object.hasOwn(types, typeOf(param)) || Object.keys(types).some((name) => findEnum(name, true) === found)) return param;
  const decoder = { [table.options.includes(found) ? "bitmask" : "constant"]: constantsOf(found) };
  const settings = { ...settingsOf(param), decoder };
  if (typeof param === "string") return [param, settings];
  return Array.isArray(param) ? [...param.filter((item) => typeof item === "string"), settings] : { ...param, settings };
}

// `exactConstants` as in setIntegers.js.
export function resolveEnums(config, { exactConstants = false } = {}) {
  table ??= loadTable(exactConstants);
  const { types = {} } = config;
  for (const [name, definition] of Object.entries(types)) {
    resolveDecoder(settingsOf(definition), name, false);
    for (const field of definition.fields ?? []) resolveDecoder(settingsOf(field), typeOf(field));
  }
  for (const collection of config.hookCollections) {
    if ("javaClass" in collection) continue;
    for (const hook of collection.hooks) {
      for (const param of hook.params ?? []) resolveDecoder(settingsOf(param), typeOf(param));
      resolveDecoder(settingsOf(hook.returns ?? {}), "");
      if (hook.params) hook.params = hook.params.map((param) => withDefaultDecoder(param, types));
      if (hook.returns && "module" in collection) hook.returns = withDefaultDecoder(hook.returns, types);
    }
  }
  return config;
}
