import { IMPORTED_C_TYPES } from "../framework/importedCTypes.generated";

// The C type of a C enum, option set or typed constant of the iOS SDK, or an object of Core Foundation, which Swift names
// `__C.<Name>`.
export type ImportedCKind = "int8" | "uint8" | "int16" | "uint16" | "int32" | "uint32" | "int64" | "uint64" | "float" | "double" | "object";

const CORE_FOUNDATION_TYPE = /^__C\.(CF|Sec)\w+Ref$/;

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
  return importedCTypesByName.get(typeName.slice(4)) ?? (CORE_FOUNDATION_TYPE.test(typeName) ? "object" : undefined);
}

export function decodeImportedCMemory(kind: ImportedCKind, address: NativePointer): unknown {
  switch (kind) {
    case "int8":
      return address.readS8();
    case "uint8":
      return address.readU8();
    case "int16":
      return address.readS16();
    case "uint16":
      return address.readU16();
    case "int32":
      return address.readS32();
    case "uint32":
      return address.readU32();
    case "int64":
      return address.readS64();
    case "uint64":
      return address.readU64();
    case "float":
      return address.readFloat();
    case "double":
      return address.readDouble();
    case "object": {
      const ptr = address.readPointer();
      return ptr.isNull() ? null : ptr;
    }
  }
}
