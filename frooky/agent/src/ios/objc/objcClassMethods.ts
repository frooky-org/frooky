import ObjC from "frida-objc-bridge";

// A name of a method starts with its kind, as the bridge writes it: `- init` of an instance, `+ alloc` of the class.
export type MethodKind = "-" | "+";

// `holder` is the class that has the method itself, its metaclass for a class method.
export type ClassMethod = { method: NativePointer; holder: NativePointer; isOwn: boolean };

const holderOf = (objcClass: NativePointer, kind: MethodKind): NativePointer => (kind === "+" ? ObjC.api.object_getClass(objcClass) : objcClass);

const selectorOf = (name: string): NativePointer => ObjC.api.sel_registerName(Memory.allocUtf8String(name.slice(2)));

// Of a class or, if it doesn't have it itself, of its nearest superclass that does.
export function findMethod(objcClass: NativePointer, name: string, selector = selectorOf(name)): ClassMethod | undefined {
  const { class_getInstanceMethod, class_getSuperclass } = ObjC.api;
  const cls = holderOf(objcClass, name[0] as MethodKind);
  const method: NativePointer = class_getInstanceMethod(cls, selector);
  if (method.isNull()) return undefined;
  let holder = cls;
  for (;;) {
    const superclass: NativePointer = class_getSuperclass(holder);
    if (superclass.isNull() || !method.equals(class_getInstanceMethod(superclass, selector))) return { method, holder, isOwn: holder.equals(cls) };
    holder = superclass;
  }
}

// Whether the class has a method itself that it also inherits, in fewer calls than findMethod().
export function overrideOf(objcClass: NativePointer, name: string): NativePointer | undefined {
  const { class_getInstanceMethod, class_getSuperclass } = ObjC.api;
  const cls = holderOf(objcClass, name[0] as MethodKind);
  const selector = registeredSelector(name);
  const method: NativePointer = class_getInstanceMethod(cls, selector);
  return method.equals(class_getInstanceMethod(class_getSuperclass(cls), selector)) ? undefined : method;
}

const registeredSelectors = new Map<string, NativePointer>();

function registeredSelector(name: string): NativePointer {
  let selector = registeredSelectors.get(name);
  if (!selector) registeredSelectors.set(name, (selector = selectorOf(name)));
  return selector;
}

// The methods that the class has itself. Unlike class_getInstanceMethod(), this never sends a message to the class, which would
// run its `+initialize`.
export function ownMethodsOf(objcClass: NativePointer): Map<string, NativePointer> {
  const { class_copyMethodList, free, method_getName, sel_getName } = ObjC.api;
  const methods = new Map<string, NativePointer>();
  const count = Memory.alloc(4);
  for (const kind of ["-", "+"] as const) {
    const list: NativePointer = class_copyMethodList(holderOf(objcClass, kind), count);
    if (list.isNull()) continue;
    try {
      for (let i = 0; i < count.readU32(); i++) {
        const method = list.add(i * Process.pointerSize).readPointer();
        const name = `${kind} ${sel_getName(method_getName(method)).readUtf8String()}`;
        // The runtime calls the first one of a selector, e.g. that of a category.
        if (!methods.has(name)) methods.set(name, method);
      }
    } finally {
      free(list);
    }
  }
  return methods;
}

// By convention, as Objective-C has no private methods. `.cxx_destruct` is one of the compiler.
const isPrivateMethod = (name: string): boolean => /^. [_.]/.test(name);

// What can be called on an object of the class or on the class, for a pattern: without the private methods of the superclasses, and
// without the methods of the root class, e.g. NSObject, which nearly every class has.
export function methodsOf(objcClass: NativePointer): Map<string, ClassMethod> {
  const { class_getSuperclass } = ObjC.api;
  const methods = new Map<string, ClassMethod>();
  for (let cls = objcClass; !cls.isNull(); cls = class_getSuperclass(cls)) {
    const isOwn = cls.equals(objcClass);
    if (!isOwn && class_getSuperclass(cls).isNull()) break;
    for (const [name, method] of ownMethodsOf(cls)) {
      if (methods.has(name) || (!isOwn && isPrivateMethod(name))) continue;
      methods.set(name, { method, holder: holderOf(cls, name[0] as MethodKind), isOwn });
    }
  }
  return methods;
}
