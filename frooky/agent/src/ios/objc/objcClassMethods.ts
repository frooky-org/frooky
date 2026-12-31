import ObjC from "frida-objc-bridge";

// A name of a method starts with its kind, as the bridge writes it: `- init` of an instance, `+ alloc` of the class.
export type MethodKind = "-" | "+";

// `holder` is the class that has the method itself, its metaclass for a class method.
export type ClassMethod = { method: NativePointer; holder: NativePointer; isOwn: boolean };

const holderOf = (objcClass: NativePointer, kind: MethodKind): NativePointer => (kind === "+" ? ObjC.api.object_getClass(objcClass) : objcClass);

const selectorOf = (name: string): NativePointer => ObjC.api.sel_registerName(Memory.allocUtf8String(name.slice(2)));

// Finds the method that a class runs for a name: its own, or that of its nearest superclass. It keeps what it finds, so it is only for one
// lookup, before the app can add a method.
export class MethodFinder {
  private readonly selector: NativePointer;
  private readonly nearest = new Map<string, Omit<ClassMethod, "isOwn"> | undefined>();

  constructor(private readonly name: string) {
    this.selector = selectorOf(name);
  }

  // Never sends a message to the class, unlike class_getInstanceMethod(), which asks a class without the method to add it. That runs its
  // `+initialize`, and some classes of iOS end the app then, e.g. LPLinkHTMLTextGenerator.
  find(objcClass: NativePointer): ClassMethod | undefined {
    const cls = this.ownerOf(objcClass);
    const found = this.findNearest(cls);
    return found && { ...found, isOwn: found.holder.equals(cls) };
  }

  // Only for a class that the hook file names: some add a method when it is first needed, e.g. those of Core Data the accessors of a property.
  findOrAsk(objcClass: NativePointer): ClassMethod | undefined {
    const found = this.find(objcClass);
    if (found || ObjC.api.class_getInstanceMethod(this.ownerOf(objcClass), this.selector).isNull()) return found;
    this.nearest.clear();
    return this.find(objcClass);
  }

  private ownerOf(objcClass: NativePointer): NativePointer {
    return holderOf(objcClass, this.name[0] as MethodKind);
  }

  private findNearest(cls: NativePointer): Omit<ClassMethod, "isOwn"> | undefined {
    const key = cls.toString();
    if (this.nearest.has(key)) return this.nearest.get(key);
    const { class_getSuperclass, method_getName } = ObjC.api;
    const method = methodListOf(cls).find((each) => method_getName(each).equals(this.selector));
    const superclass: NativePointer = class_getSuperclass(cls);
    const found = method ? { method, holder: cls } : superclass.isNull() ? undefined : this.findNearest(superclass);
    this.nearest.set(key, found);
    return found;
  }
}

// The runtime calls the first one of a selector, e.g. that of a category.
function methodListOf(cls: NativePointer): NativePointer[] {
  const { class_copyMethodList, free } = ObjC.api;
  const count = Memory.alloc(4);
  const list: NativePointer = class_copyMethodList(cls, count);
  if (list.isNull()) return [];
  try {
    return Array.from({ length: count.readU32() }, (_, i) => list.add(i * Process.pointerSize).readPointer());
  } finally {
    free(list);
  }
}

// Whether the class has a method itself that it also inherits, in fewer calls than a MethodFinder.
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

// The methods that the class has itself.
export function ownMethodsOf(objcClass: NativePointer): Map<string, NativePointer> {
  const { method_getName, sel_getName } = ObjC.api;
  const methods = new Map<string, NativePointer>();
  for (const kind of ["-", "+"] as const) {
    for (const method of methodListOf(holderOf(objcClass, kind))) {
      const name = `${kind} ${sel_getName(method_getName(method)).readUtf8String()}`;
      if (!methods.has(name)) methods.set(name, method);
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
