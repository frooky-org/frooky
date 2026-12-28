import type { Decodable } from "../decoders/framework/decodable";
import type { ValueSettings } from "../decoders/framework/decoderTypes";
import type { NativeHookDeclaration } from "../hook/hookDeclaration";
import { declaredTargetFields, reportSkippedHook } from "../hook/skippedHooks";
import { paramNameHint } from "../input/inputDecodableTypes";
import type { InputTypeDefinitions } from "../input/inputStructTypes";
import { structFieldParts } from "../input/inputStructTypes";
import type { HookFileTypes } from "../input/inputTypes";
import { logger } from "../logger";
import { errorMessage } from "../utils";
import { isCStructText, parseCStruct } from "./cStructText";
import { hasDecoder } from "./decoders/framework/nativeDecoderResolver";
import type { NativeRegistry } from "./decoders/framework/nativeRegistry";
import { StructLayouts } from "./nativeStructs";
import { CTypes, cTypesOf, typeParts } from "./nativeTypes";

const usable = new WeakMap<HookFileTypes, HookFileTypes>();

// The `types` of a hook file without the structs that frooky can't lay out, each of which it logs once.
export function usableTypes(types: HookFileTypes, registry: NativeRegistry): HookFileTypes {
  let checked = usable.get(types);
  if (!checked) usable.set(types, (checked = { ...types, definitions: usableDefinitions(types.definitions, registry) }));
  return checked;
}

function usableDefinitions(definitions: InputTypeDefinitions, registry: NativeRegistry): InputTypeDefinitions {
  const without = <T>(name: string, read: () => T): T | undefined => {
    try {
      return read();
    } catch (e) {
      logger.warn(`'${name}' of 'types' is not used, so a pointer to it is shown as an address: ${errorMessage(e)}`);
      return undefined;
    }
  };
  const parsed: InputTypeDefinitions = {};
  for (const [name, definition] of Object.entries(definitions)) {
    const type = isCStructText(definition) ? without(name, () => parseCStruct(definition)) : definition;
    if (type !== undefined) parsed[name] = type;
  }
  const layouts = new StructLayouts(new CTypes(registry, parsed));
  return Object.fromEntries(
    Object.entries(parsed).filter(([name, type]) => typeof type === "string" || without(name, () => layouts.layoutOf(name, type)) !== undefined),
  );
}

// Only the entries that a value needs, so that a change of `types` installs no other hook again. An object needs all of them,
// as only the running app knows its class and those of the objects in it.
function typesUsedBy(type: string, { definitions, settings }: HookFileTypes, registry: NativeRegistry) {
  const types: InputTypeDefinitions = {};
  const settingsByType: Record<string, ValueSettings> = {};
  const seen = new Set<string>();
  const pending = [type];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { name } = typeParts(next);
    if (seen.has(name)) continue;
    seen.add(name);
    if (registry.objects?.runtimeType?.(name)) Object.assign(settingsByType, settings);
    // Only its code says which types a decoder uses.
    if (hasDecoder(registry, name)) return { types: definitions, settingsByType: settings };
    if (Object.hasOwn(settings, name)) settingsByType[name] = settings[name];
    if (Object.hasOwn(definitions, name)) types[name] = definitions[name];
    const definition = types[name] ?? registry.types[name];
    if (typeof definition === "string") pending.push(definition);
    else if (definition && "fields" in definition) pending.push(...definition.fields.map((field) => structFieldParts(field).type));
  }
  return { ...(Object.keys(types).length > 0 && { types }), ...(Object.keys(settingsByType).length > 0 && { settingsByType }) };
}

type Values = Pick<NativeHookDeclaration, "params" | "returns">;

const NO_TYPES: HookFileTypes = { definitions: {}, settings: {} };

// Adds to each value what `types` of the hook file and the registry say about its type.
export function withTypes<T extends Values>(values: T, registry: NativeRegistry, types: HookFileTypes = NO_TYPES): T {
  const cTypes = cTypesOf(registry, types.definitions);
  const define = <TValue extends Decodable>(value: TValue): TValue => {
    const [, ...standsFor] = cTypes.namesOf(value.type);
    return {
      ...value,
      ...(standsFor.length > 0 && { cType: standsFor.pop() }),
      ...typesUsedBy(value.type, types, registry),
    };
  };
  return { ...values, ...(values.params && { params: values.params.map(define) }), ...(values.returns && { returns: define(values.returns) }) };
}

// A value of an unknown type can be in any register: a `float` or a struct also moves the registers of the values after it.
export function skipHooksWithUnknownTypes(hooks: NativeHookDeclaration[], module: string, types: CTypes): NativeHookDeclaration[] {
  const undefinedNames = new Set<string>();
  const badDefinitions = new Set<string>();
  const structsByValue = new Set<string>();
  const nameHints = new Set<string>();
  const skipped: string[] = [];
  const kept = hooks.filter((hook) => {
    const unknown = [...(hook.params ?? []), ...(hook.returns ? [hook.returns] : [])].filter(({ type }) =>
      ["unknown", "struct"].includes(types.shapeOf(type).kind),
    );
    if (unknown.length === 0) return true;
    for (const { type, cType } of unknown) {
      const { name } = typeParts(type);
      if (types.shapeOf(type).kind === "struct") structsByValue.add(name);
      else if (cType === undefined) undefinedNames.add(name);
      else badDefinitions.add(`${name}: ${cType}`);
    }
    const nameHint = hook.params && unknown.includes(hook.params[1]) ? paramNameHint(hook.params) : undefined;
    if (nameHint) nameHints.add(nameHint);
    skipped.push(hook.symbol ?? hook.offset);
    const reasons = unknown.map(({ type, cType }) => {
      const { name } = typeParts(type);
      return types.shapeOf(type).kind === "struct" ? `it takes or returns ${name} by value` : `frooky doesn't know the type ${cType ?? name}`;
    });
    reportSkippedHook({ kind: "native", target: declaredTargetFields("native", hook), reason: [...new Set(reasons)].join(", ") });
    return false;
  });
  if (skipped.length > 0) {
    const names = [...undefinedNames];
    const reasons = [
      names.length > 0 &&
        `frooky doesn't know the type${names.length > 1 ? "s" : ""} ${names.join(", ")}, so it can't tell where the values are. ${[...nameHints, nameHints.size > 0 ? "Otherwise, say" : "Say"].join(" ")} what ${names.length > 1 ? "they stand" : "it stands"} for at the top of the hook file: 'types: { ${names.map((name) => `${name}: ...`).join(", ")} }'`,
      badDefinitions.size > 0 && `frooky doesn't know the type in 'types: { ${[...badDefinitions].join(", ")} }' either`,
      structsByValue.size > 0 && `the function takes or returns ${[...structsByValue].join(", ")} by value`,
    ].filter((reason) => reason !== false);
    logger.warn(
      `Skipping ${skipped.join(", ")} of ${module}: ${reasons.join(". ")}. Use a basic type, e.g. int, unsigned int, float, double or void *. A struct passed by value can't be decoded: leave it and the parameters after it out.`,
    );
  }
  return kept;
}
