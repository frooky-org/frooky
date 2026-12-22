import { IMPORTED_C_TYPES } from "./importedCTypes.generated";

// The C type of a C enum, option set or typed constant of the iOS SDK, which Swift names `__C.<Name>`.
export type ImportedCKind = "int8" | "uint8" | "int16" | "uint16" | "int32" | "uint32" | "int64" | "uint64" | "float" | "double" | "object";

let importedCTypesByName: Map<string, ImportedCKind> | undefined;

export function importedCKindOf(typeName: string): ImportedCKind | undefined {
  if (!typeName.startsWith("__C.")) return undefined;
  if (!importedCTypesByName) {
    importedCTypesByName = new Map();
    for (const [kind, names] of Object.entries(IMPORTED_C_TYPES)) {
      for (const name of names.split(" ")) {
        if (name) importedCTypesByName.set(name, kind as ImportedCKind);
      }
    }
  }
  return importedCTypesByName.get(typeName.slice(4));
}
