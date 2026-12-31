import ObjC from "frida-objc-bridge";
import { withClassOfHiddenFields } from "../../../../shared/decoders/framework/memberChoice";
import { nameOfClass } from "./objcClassInfo";

// `encoding` is empty for a field that is declared in Swift, see swiftFieldsOf().
export type ObjcField = { name: string; hiddenName?: string; encoding: string; offset: number };

const textAt = (text: NativePointer): string => (text.isNull() ? "" : text.readUtf8String()!);

// Without those of its superclasses.
export function ownFieldsOf(objcClass: NativePointer): ObjcField[] {
  const { class_copyIvarList, free, ivar_getName, ivar_getOffset, ivar_getTypeEncoding } = ObjC.api;
  const count = Memory.alloc(4);
  const list: NativePointer = class_copyIvarList(objcClass, count);
  if (list.isNull()) return [];
  try {
    return Array.from({ length: count.readU32() }, (_, i) => {
      const field = list.add(i * Process.pointerSize).readPointer();
      return { name: textAt(ivar_getName(field)), encoding: textAt(ivar_getTypeEncoding(field)), offset: ivar_getOffset(field).toInt32() };
    });
  } finally {
    free(list);
  }
}

// Those of the class, then those of its superclasses. A root class, e.g. NSObject, only has the pointer to the class.
export function fieldsOfClass(objcClass: NativePointer): ObjcField[] {
  const classes: [string, ObjcField[]][] = [];
  const superclassOf = (current: NativePointer): NativePointer => ObjC.api.class_getSuperclass(current);
  for (let current = objcClass; !superclassOf(current).isNull(); current = superclassOf(current)) {
    classes.push([nameOfClass(current), ownFieldsOf(current)]);
  }
  return withClassOfHiddenFields(classes).flat();
}
