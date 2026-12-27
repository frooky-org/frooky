import type { DecoderChoice } from "../frookySettings";
import { isLargeInteger } from "../utils";
import type { Constants } from "./constantNames";

export function decoderParts(choice: DecoderChoice): { name: string; options?: unknown } {
  if (typeof choice === "string") return { name: choice };
  const [[name, options]] = Object.entries(choice);
  // One decoder can have both `fields` and `call`.
  return { name, options: name === "fields" || name === "call" ? choice : options };
}

export function decoderName(choice: DecoderChoice | undefined): string | undefined {
  return choice === undefined ? undefined : decoderParts(choice).name;
}

export function constantsWithValues(choice: DecoderChoice | undefined): Constants | undefined {
  if (choice === undefined) return undefined;
  const { name, options } = decoderParts(choice);
  if ((name !== "constant" && name !== "bitmask") || typeof options !== "object" || options === null) return undefined;
  const entries = Object.entries(options);
  if (entries.every(([, value]) => typeof value === "number")) return options as Constants;
  if (!entries.every(([, value]) => typeof value === "number" || isLargeInteger(value))) return undefined;
  return Object.fromEntries(entries.map(([name, value]) => [name, isLargeInteger(value) ? value.$integer : value]));
}
