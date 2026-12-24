import type { ConstantValues, DecoderChoice } from "../frookySettings";

export function decoderParts(choice: DecoderChoice): { name: string; options?: unknown } {
  if (typeof choice === "string") return { name: choice };
  const [[name, options]] = Object.entries(choice);
  // One decoder can have both `fields` and `call`.
  return { name, options: name === "fields" || name === "call" ? choice : options };
}

export function decoderName(choice: DecoderChoice | undefined): string | undefined {
  return choice === undefined ? undefined : decoderParts(choice).name;
}

// The types that a decoder names with `as`, also for its fields.
export function typesOfAs(settings: unknown): string[] {
  if (typeof settings !== "object" || settings === null) return [];
  return Object.entries(settings).flatMap(([name, value]) => (name === "as" && typeof value === "string" ? [value] : typesOfAs(value)));
}

export function constantsWithValues(choice: DecoderChoice | undefined): ConstantValues | undefined {
  if (choice === undefined) return undefined;
  const { name, options } = decoderParts(choice);
  if ((name !== "constant" && name !== "bitmask") || typeof options !== "object" || options === null) return undefined;
  return Object.values(options).every((value) => typeof value === "number") ? (options as ConstantValues) : undefined;
}
