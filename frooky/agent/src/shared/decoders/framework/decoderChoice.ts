import type { DecoderChoice } from "../../frookySettings";
import { isLargeInteger } from "../../utils";
import type { Constants } from "./constantNames";
import type { DecoderClass, DecoderClasses, KnownType, ValueSettings } from "./decoderTypes";
import type { ValueReaders } from "./valueConverter";

// Class names are minified in release builds, so the logs use the names in the lists of the build.
const classNames = new WeakMap<DecoderClass, string>();

export function decoderParts(choice: DecoderChoice): { name: string; options?: unknown; decoderClass?: DecoderClass } {
  if (typeof choice === "string") return { name: choice };
  if (typeof choice === "function") {
    const decoderClass = choice as DecoderClass;
    return { name: decoderClass.decoderName ?? classNames.get(decoderClass) ?? decoderClass.name, decoderClass };
  }
  const [[name, options]] = Object.entries(choice);
  // One decoder can have both `fields` and `call`.
  return { name, options: name === "fields" || name === "call" ? choice : options };
}

export function decoderName(choice: DecoderChoice | undefined): string | undefined {
  return choice === undefined ? undefined : decoderParts(choice).name;
}

// What frooky knows about the types of a language: its registry, and the decoders that name a type themselves.
export function withDecoders<T>(registry: Readonly<Record<string, KnownType<T>>>, decoders: DecoderClasses): Record<string, KnownType<T>> {
  const known: Record<string, KnownType<T>> = { ...registry };
  for (const [name, decoder] of Object.entries(decoders)) {
    classNames.set(decoder, name);
    for (const type of decoder.types ?? []) {
      if (/[*$]/.test(type)) throw new Error(`${name} needs the name of its type without '*' and with '.' for a nested class, not '${type}'`);
      const entry = Object.hasOwn(known, type) ? known[type] : undefined;
      if (entry?.decoder) throw new Error(`frooky has two decoders for ${type}: ${name} and ${decoderName(entry.decoder)}`);
      known[type] = { ...entry, decoder };
    }
  }
  return known;
}

const SETTINGS: Readonly<Record<keyof ValueSettings, true>> = {
  decoder: true,
  slice: true,
  byteFormat: true,
  maxLength: true,
  maxItems: true,
  maxDepth: true,
  maxBytesRead: true,
  objectId: true,
};

function partOf(entry: object | undefined, isSetting: boolean): object | undefined {
  const part = Object.entries(entry ?? {}).filter(([key]) => Object.hasOwn(SETTINGS, key) === isSetting);
  return part.length > 0 ? Object.fromEntries(part) : undefined;
}

// The two parts of an entry of a registry.
export const settingsIn = (entry: KnownType<any> | undefined): ValueSettings | undefined => partOf(entry, true);
export const readersIn = <T>(entry: KnownType<T> | undefined): ValueReaders<T> | undefined => partOf(entry, false);

export function constantsWithValues(choice: DecoderChoice | undefined): Constants | undefined {
  if (choice === undefined) return undefined;
  const { name, options } = decoderParts(choice);
  if ((name !== "constant" && name !== "bitmask") || typeof options !== "object" || options === null) return undefined;
  const entries = Object.entries(options);
  if (entries.every(([, value]) => typeof value === "number")) return options as Constants;
  if (!entries.every(([, value]) => typeof value === "number" || isLargeInteger(value))) return undefined;
  return Object.fromEntries(entries.map(([name, value]) => [name, isLargeInteger(value) ? value.$integer : value]));
}
