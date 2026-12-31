import ObjC from "frida-objc-bridge";
import { bitsFromNumber } from "../../../../shared/gum/nativeFloatArgs";
import type { ValueLayout } from "../../objcBridgeWorkarounds";
import { fridaTypeOf, layoutOfValue, objcMessages, returnEncodingOf, writeStruct } from "../../objcBridgeWorkarounds";

// `encoding` is the one of what it returns, with the class of an object if a property declares it.
export type ObjcMethod = {
  name: string;
  encoding: string;
  isAvailable?: (object: NativePointer) => boolean;
  call: (object: NativePointer) => NativePointer;
};

// They would free the object that the app uses, reset it, or leave a copy behind that nobody frees.
const MANAGES_MEMORY = /^(dealloc|finalize|release|autorelease|retain|init|copy|mutableCopy)$/;

// The names after which the caller owns the object that a method returns, which would never be freed: `copyItems`, but not `copyright`.
// https://clang.llvm.org/docs/AutomaticReferenceCounting.html#method-families
const RETURNS_OWNED = /^_*(alloc|copy|init|mutableCopy|new)(?![a-z])/;

function runtimeFunction(name: string, argCount: number): (...args: NativePointer[]) => NativePointer {
  let call: NativeFunction<NativePointer, NativePointer[]> | undefined;
  return (...args) => (call ??= new NativeFunction(Module.getGlobalExportByName(name), "pointer", new Array(argCount).fill("pointer")))(...args);
}

const propertyNamed = runtimeFunction("class_getProperty", 2);
const copyPropertyList = runtimeFunction("class_copyPropertyList", 2);
const copyClassProtocolList = runtimeFunction("class_copyProtocolList", 2);
const copyParentProtocolList = runtimeFunction("protocol_copyProtocolList", 2);
const copyProtocolPropertyList = runtimeFunction("protocol_copyPropertyList", 2);
const nameOfProtocol = runtimeFunction("protocol_getName", 1);
const attributesOfProperty = runtimeFunction("property_getAttributes", 1);
const nameOfProperty = runtimeFunction("property_getName", 1);

let cachedProtocolMethodDesc: NativeFunction<[NativePointer, NativePointer], [NativePointer, NativePointer, number, number]> | undefined;
let cachedCopyProtocolPropertyList2: NativeFunction<NativePointer, [NativePointer, NativePointer, number, number]> | null | undefined;
const protocolPropertiesCache = new Map<string, PropertyInfo[]>();

function protocolMethodEncoding(protocol: NativePointer, selector: NativePointer): string | undefined {
  cachedProtocolMethodDesc ??= new NativeFunction(
    Module.getGlobalExportByName("protocol_getMethodDescription"),
    ["pointer", "pointer"],
    ["pointer", "pointer", "bool", "bool"],
  );
  for (const req of [1, 0]) {
    const [sel, types] = cachedProtocolMethodDesc(protocol, selector, req, 1);
    if (!sel.isNull() && !types.isNull()) return types.readUtf8String() ?? undefined;
  }
  return undefined;
}

function readPointerList(copy: (countOut: NativePointer) => NativePointer): NativePointer[] {
  const count = Memory.alloc(4);
  const list = copy(count);
  if (list.isNull()) return [];
  try {
    return Array.from({ length: count.readU32() }, (_, i) => list.add(i * Process.pointerSize).readPointer());
  } finally {
    ObjC.api.free(list);
  }
}

function registerBits(value: NativeFunctionReturnValue, layout: ValueLayout): NativePointer {
  if (layout.kind === "struct") return writeStruct(layout, value as unknown[]);
  if (typeof value !== "number") return value as NativePointer;
  const { fridaType } = layout as { fridaType: string };
  if (fridaType === "float" || fridaType === "double") return bitsFromNumber(value, fridaType === "float" ? 4 : 8);
  return ptr(value);
}

// E.g. `T@"NSString",R,C,GisHidden,V_name`.
const attributesOf = (property: NativePointer): string => attributesOfProperty(property).readUtf8String()!;
const typeIn = (attributes: string): string => /^T(@"[^"]*"|[^,]*)/.exec(attributes)![1];
const getterIn = (attributes: string): string | undefined => /,G([^,]+)/.exec(attributes)?.[1];

type PropertyInfo = { getter: string; type: string };

const toPropertyInfo = (property: NativePointer): PropertyInfo => {
  const attributes = attributesOf(property);
  return { getter: getterIn(attributes) ?? nameOfProperty(property).readUtf8String()!, type: typeIn(attributes) };
};

const classPropertiesOf = (cls: NativePointer): PropertyInfo[] => readPointerList((count) => copyPropertyList(cls, count)).map(toPropertyInfo);

function protocolPropertiesOf(protocol: NativePointer): PropertyInfo[] {
  const key = protocol.toString();
  const cached = protocolPropertiesCache.get(key);
  if (cached) return cached;
  if (cachedCopyProtocolPropertyList2 === undefined) {
    const addr = Module.findGlobalExportByName("protocol_copyPropertyList2");
    cachedCopyProtocolPropertyList2 = addr ? new NativeFunction(addr, "pointer", ["pointer", "pointer", "bool", "bool"]) : null;
  }
  const props = [1, 0].flatMap((req) =>
    readPointerList((count) =>
      cachedCopyProtocolPropertyList2
        ? cachedCopyProtocolPropertyList2(protocol, count, req, 1)
        : req
          ? copyProtocolPropertyList(protocol, count)
          : NULL,
    ).map(toPropertyInfo),
  );
  protocolPropertiesCache.set(key, props);
  return props;
}

function declaredTypeOf(objcClass: NativePointer, name: string): string | undefined {
  const property = propertyNamed(objcClass, Memory.allocUtf8String(name));
  if (!property.isNull()) return typeIn(attributesOf(property));
  for (let current = objcClass; !current.isNull(); current = ObjC.api.class_getSuperclass(current)) {
    const match = classPropertiesOf(current).find(({ getter }) => getter === name);
    if (match) return match.type;
  }
  return undefined;
}

function adoptedProtocolsOf(objcClass: NativePointer, includeRootClass = true): NativePointer[] {
  const visited = new Set<string>();
  const protocols: NativePointer[] = [];
  const enqueue = (items: NativePointer[]) => {
    for (const proto of items) {
      if (proto.isNull()) continue;
      const key = nameOfProtocol(proto).readUtf8String() ?? proto.toString();
      if (!visited.has(key)) {
        visited.add(key);
        protocols.push(proto);
      }
    }
  };
  const superclassOf = (cls: NativePointer): NativePointer => ObjC.api.class_getSuperclass(cls);
  for (let current = objcClass; !current.isNull(); current = superclassOf(current)) {
    if (!includeRootClass && superclassOf(current).isNull()) break;
    enqueue(readPointerList((count) => copyClassProtocolList(current, count)));
  }
  for (let i = 0; i < protocols.length; i++) {
    enqueue(readPointerList((count) => copyParentProtocolList(protocols[i], count)));
  }
  return protocols;
}

function resolveMethodWith(
  objcClass: NativePointer,
  name: string,
  getProtocols: () => NativePointer[],
  knownPropertyType?: string,
): ObjcMethod | undefined {
  if (name.includes(":") || MANAGES_MEMORY.test(name)) return undefined;
  const selector = ObjC.selector(name);
  const method: NativePointer = ObjC.api.class_getInstanceMethod(objcClass, selector);
  const checkResponds = method.isNull();
  let typeEncoding: string | null | undefined;
  let protocolDeclaredType = knownPropertyType;
  if (!checkResponds) {
    typeEncoding = ObjC.api.method_getTypeEncoding(method).readUtf8String();
  } else {
    for (const protocol of getProtocols()) {
      typeEncoding = protocolMethodEncoding(protocol, selector);
      if (typeEncoding !== undefined) {
        protocolDeclaredType ??= protocolPropertiesOf(protocol).find(({ getter }) => getter === name)?.type;
        break;
      }
    }
  }
  if (!typeEncoding) return undefined;
  const returned = returnEncodingOf(typeEncoding);
  const layout = returned === "v" ? undefined : layoutOfValue(returned);
  if (layout === undefined) return undefined;
  const declaredType = knownPropertyType ?? declaredTypeOf(objcClass, name) ?? protocolDeclaredType;
  // The getter of a property never gives its object away.
  if (declaredType === undefined && RETURNS_OWNED.test(name) && /^[@^]/.test(returned)) return undefined;
  const send = new NativeFunction(Module.getGlobalExportByName("objc_msgSend"), fridaTypeOf(layout) as NativeFunctionReturnType, [
    "pointer",
    "pointer",
  ]);
  return {
    name,
    encoding: (returned === "@" && declaredType) || returned,
    ...(checkResponds && { isAvailable: (object: NativePointer) => !object.isNull() && objcMessages.respondsToSelector(object, selector) !== 0 }),
    call: (object) => registerBits(send(object, selector), layout),
  };
}

// Falls back to adopted protocol metadata for selectors forwarded at runtime (e.g. `<UITextInputTraits>` on `UITextField`).
export function methodOfClass(objcClass: NativePointer, name: string): ObjcMethod | undefined {
  return resolveMethodWith(objcClass, name, () => adoptedProtocolsOf(objcClass));
}

// The getters of the properties of a class, its superclasses and their adopted protocols, without those of the root class/protocol.
export function propertiesOfClass(objcClass: NativePointer): ObjcMethod[] {
  const typesByGetter = new Map<string, string>();
  const superclassOf = (current: NativePointer): NativePointer => ObjC.api.class_getSuperclass(current);
  for (let current = objcClass; !superclassOf(current).isNull(); current = superclassOf(current)) {
    for (const { getter, type } of classPropertiesOf(current)) {
      if (!typesByGetter.has(getter)) typesByGetter.set(getter, type);
    }
  }
  const protocols = adoptedProtocolsOf(objcClass, false);
  for (const protocol of protocols) {
    if (nameOfProtocol(protocol).readUtf8String() !== "NSObject") {
      for (const { getter, type } of protocolPropertiesOf(protocol)) {
        if (!typesByGetter.has(getter)) typesByGetter.set(getter, type);
      }
    }
  }
  let allProtocols: NativePointer[] | undefined;
  return [...typesByGetter].flatMap(
    ([name, type]) => resolveMethodWith(objcClass, name, () => (allProtocols ??= adoptedProtocolsOf(objcClass)), type) ?? [],
  );
}
