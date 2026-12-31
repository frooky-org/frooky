import ObjC from "frida-objc-bridge";

// Nearly every class implements the protocol NSObject, so a hook file always means the class of this name.
const ROOT = "NSObject";

export function protocolNamed(name: string): ObjC.Protocol | undefined {
  const protocol = name === ROOT ? undefined : ObjC.protocols[name];
  return protocol instanceof ObjC.Protocol ? protocol : undefined;
}

let conformsToProtocol: NativeFunction<number, [NativePointer, NativePointer]> | undefined;

// Whether the class itself declares the protocol, or one that extends it. Its subclasses implement it too.
export function declaresProtocol(objcClass: NativePointer, { handle }: ObjC.Protocol): boolean {
  conformsToProtocol ??= new NativeFunction(Module.getGlobalExportByName("class_conformsToProtocol"), "bool", ["pointer", "pointer"]);
  return conformsToProtocol(objcClass, handle) !== 0;
}

export function implementsProtocol(objcClass: NativePointer, protocol: ObjC.Protocol): boolean {
  for (let cls = objcClass; !cls.isNull(); cls = ObjC.api.class_getSuperclass(cls)) if (declaresProtocol(cls, protocol)) return true;
  return false;
}

// The methods that it declares, required or not, e.g. `- save`, also those of the protocols that it extends, but not of NSObject.
export function methodNamesOf(protocol: ObjC.Protocol): string[] {
  const extended = Object.values(protocol.protocols).filter(({ name }) => name !== ROOT);
  return [...new Set([...Object.keys(protocol.methods), ...extended.flatMap(methodNamesOf)])];
}
