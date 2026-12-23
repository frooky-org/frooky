import type { Metadata } from "frida-swift-bridge/abi";
import { MetadataKind, typeName } from "frida-swift-bridge/abi";

// What the runtime writes in the name of a private type, e.g. `MyApp.(unknown context at $1042e4a50).Secret`.
const UNKNOWN_CONTEXT = /\(unknown context at \$[0-9a-f]+\)\./g;

const names = new Map<string, string>();
const namedMetadata = new Map<string, Metadata>();

// As in the symbols of Swift, where a class of Objective-C is in the module `__C`.
function fullNameOf(metadata: Metadata): string {
  const name = typeName(metadata);
  return metadata.kind === MetadataKind.ObjCClassWrapper && !name.includes(".") ? `__C.${name}` : name;
}

// The name of a type, by which metadataNamed() finds it again, also if the app has no name that leads to it.
export function nameOfType(metadata: Metadata): string {
  const key = metadata.handle.toString();
  let name = names.get(key);
  if (name === undefined) {
    const fullName = fullNameOf(metadata);
    name = fullName.replace(UNKNOWN_CONTEXT, "");
    // Two files can each have a private type of one name.
    if (namedMetadata.has(name)) name = fullName;
    names.set(key, name);
    namedMetadata.set(name, metadata);
  }
  return name;
}

export const metadataNamed = (name: string): Metadata | undefined => namedMetadata.get(name);
