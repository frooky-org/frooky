import ObjC from "frida-objc-bridge";
import { ClassMetadata, Metadata, MetadataKind } from "frida-swift-bridge/abi";
import { nameOfType } from "../decoders/helpers/swiftMetadata";
import { withoutOrigin } from "../swiftMethodDeclaration";

// The types of the hook file that only inherit a hooked method, whose code also runs for others.
export class SwiftReceivers {
  // By the type of the value, as asking for its superclasses is most of the time of a call that isn't recorded.
  private readonly known = new Map<string, string | undefined>();

  // Their names by the address of their descriptor.
  constructor(private readonly names: ReadonlyMap<string, string>) {}

  // The one that a value of this type belongs to, or undefined.
  nameFor(type: NativePointer): string | undefined {
    const key = type.toString();
    if (!this.known.has(key)) this.known.set(key, this.find(type));
    return this.known.get(key);
  }

  private find(type: NativePointer): string | undefined {
    for (const { handle } of descriptorsOf(type)) {
      const name = this.names.get(handle.strip().toString());
      if (name !== undefined) return name;
    }
    return undefined;
  }
}

// The type whose function Swift calls through a protocol. Other calls can run the same code, as the optimizer shares it between functions.
// They leave anything in the register in which Swift passes the type to this one.
export class SwiftWitnessReceiver {
  private readonly known = new Set<string>();

  // By the address of its descriptor.
  constructor(private readonly descriptor: NativePointer) {}

  // Also for one of its subclasses.
  isTypeOf(register: NativePointer): boolean {
    const key = register.toString();
    if (this.known.has(key)) return true;
    try {
      for (const { handle } of descriptorsOf(register)) {
        if (!handle.strip().equals(this.descriptor)) continue;
        this.known.add(key);
        return true;
      }
    } catch {
      // It is no type.
    }
    return false;
  }
}

// Of the type and its superclasses, the nearest first. A class of Objective-C has none, e.g. the one that the runtime creates for an
// observed object.
function* descriptorsOf(type: NativePointer) {
  const metadata = new Metadata(type);
  if (metadata.kind !== MetadataKind.Class) {
    yield metadata.description;
    return;
  }
  for (let cls: ClassMetadata | null = new ClassMetadata(type); cls; cls = cls.superclass) if (cls.isTypeMetadata) yield cls.description;
}

export const classOf = (object: NativePointer): NativePointer => ObjC.api.object_getClass(object);

const classTypes = new Map<string, boolean>();

export function isClass(type: NativePointer): boolean {
  const key = type.toString();
  let known = classTypes.get(key);
  if (known === undefined) classTypes.set(key, (known = new Metadata(type).kind === MetadataKind.Class));
  return known;
}

const typeNames = new Map<string, string>();

// As events name it, with its generic arguments.
export function nameOfReceiver(type: NativePointer): string {
  const key = type.toString();
  let name = typeNames.get(key);
  if (name === undefined) {
    let metadata = new Metadata(type);
    if (metadata.kind === MetadataKind.Class) {
      let cls: ClassMetadata | null = new ClassMetadata(type);
      while (cls && !cls.isTypeMetadata) cls = cls.superclass;
      if (cls) metadata = new Metadata(cls.handle);
    }
    typeNames.set(key, (name = withoutOrigin(nameOfType(metadata))));
  }
  return name;
}
