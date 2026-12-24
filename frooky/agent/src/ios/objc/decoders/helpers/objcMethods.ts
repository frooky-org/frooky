import ObjC from "frida-objc-bridge";
import { bitsFromNumber } from "../../../../shared/gum/nativeFloatArgs";
import type { ValueLayout } from "../../objcBridgeWorkarounds";
import { fridaTypeOf, layoutFromEncoding, returnEncodingOf, writeStruct } from "../../objcBridgeWorkarounds";

// `encoding` is the one of what it returns, with the class of an object if a property declares it.
export type ObjcMethod = { name: string; encoding: string; call: (object: NativePointer) => NativePointer };

// They would free the object that the app uses, reset it, or leave a copy behind that nobody frees.
const MANAGES_MEMORY = /^(dealloc|finalize|release|autorelease|retain|init|copy|mutableCopy)$/;

function runtimeFunction(name: string, argCount: number): (...args: NativePointer[]) => NativePointer {
  let call: NativeFunction<NativePointer, NativePointer[]> | undefined;
  return (...args) => (call ??= new NativeFunction(Module.getGlobalExportByName(name), "pointer", new Array(argCount).fill("pointer")))(...args);
}

const propertyNamed = runtimeFunction("class_getProperty", 2);
const copyPropertyList = runtimeFunction("class_copyPropertyList", 2);
const attributesOfProperty = runtimeFunction("property_getAttributes", 1);
const nameOfProperty = runtimeFunction("property_getName", 1);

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

function declaredTypeOf(objcClass: NativePointer, name: string): string | undefined {
  const property = propertyNamed(objcClass, Memory.allocUtf8String(name));
  return property.isNull() ? undefined : typeIn(attributesOf(property));
}

export function methodOfClass(objcClass: NativePointer, name: string): ObjcMethod | undefined {
  if (name.includes(":") || MANAGES_MEMORY.test(name)) return undefined;
  const selector = ObjC.selector(name);
  const method: NativePointer = ObjC.api.class_getInstanceMethod(objcClass, selector);
  if (method.isNull()) return undefined;
  const returned = returnEncodingOf(ObjC.api.method_getTypeEncoding(method).readUtf8String());
  const layout = returned === "v" ? undefined : layoutFromEncoding(returned);
  if (layout === undefined) return undefined;
  const send = new NativeFunction(Module.getGlobalExportByName("objc_msgSend"), fridaTypeOf(layout) as NativeFunctionReturnType, [
    "pointer",
    "pointer",
  ]);
  return {
    name,
    encoding: (returned === "@" && declaredTypeOf(objcClass, name)) || returned,
    call: (object) => registerBits(send(object, selector), layout),
  };
}

function ownGettersOf(objcClass: NativePointer): string[] {
  const count = Memory.alloc(4);
  const list = copyPropertyList(objcClass, count);
  if (list.isNull()) return [];
  try {
    return Array.from({ length: count.readU32() }, (_, i) => {
      const property = list.add(i * Process.pointerSize).readPointer();
      return getterIn(attributesOf(property)) ?? nameOfProperty(property).readUtf8String()!;
    });
  } finally {
    ObjC.api.free(list);
  }
}

// The getters of the properties of a class and its superclasses, without those of the root class. Unlike a name, a property
// says that the method gives a value.
export function propertiesOfClass(objcClass: NativePointer): ObjcMethod[] {
  const names = new Set<string>();
  const superclassOf = (current: NativePointer): NativePointer => ObjC.api.class_getSuperclass(current);
  for (let current = objcClass; !superclassOf(current).isNull(); current = superclassOf(current)) {
    for (const name of ownGettersOf(current)) names.add(name);
  }
  return [...names].flatMap((name) => methodOfClass(objcClass, name) ?? []);
}
