import ObjC from "frida-objc-bridge";
import type { NamePattern } from "../../shared/namePattern";
import { compileNamePattern } from "../../shared/namePattern";
import { isObservedClass, nameOfClass } from "./decoders/helpers/objcClassInfo";
import { loadedObjcClassNames } from "./objcBridgeWorkarounds";
import type { SubclassIndex } from "./objcSubclasses";
import { loadedSubclassIndex } from "./objcSubclasses";

export const isNSObject = (objcClass: NativePointer): boolean => nameOfClass(objcClass) === "NSObject";

export function classNamed(name: string): NativePointer | undefined {
  const objcClass: NativePointer = ObjC.api.objc_lookUpClass(Memory.allocUtf8String(name));
  return objcClass.isNull() ? undefined : objcClass;
}

let copyClassNames: NativeFunction<NativePointer, [NativePointer, NativePointer]> | undefined;

// Not objc_copyClassNamesForImage(), which first looks up the path of every loaded image.
export function objcClassNamesInModules(modules: readonly Module[]): string[] {
  copyClassNames ??= new NativeFunction(Module.getGlobalExportByName("objc_copyClassNamesForImageHeader"), "pointer", ["pointer", "pointer"]);
  const count = Memory.alloc(4);
  const names: string[] = [];
  for (const { base } of modules) {
    const list = copyClassNames(base, count);
    if (list.isNull()) continue;
    try {
      for (let i = 0; i < count.readU32(); i++) {
        const name = list
          .add(i * Process.pointerSize)
          .readPointer()
          .readUtf8String();
        if (name) names.push(name);
      }
    } finally {
      ObjC.api.free(list);
    }
  }
  return names;
}

type LoadedClass = { name: string; handle: NativePointer };
type ClassesOfModules = { classes: LoadedClass[]; bySuperclass: Map<string, LoadedClass[]> };
const classesOfLoad = new WeakMap<readonly Module[], ClassesOfModules>();

// Once per load, as every lookup asks for them. A library can bring thousands of classes.
function classesInModules(modules: readonly Module[]): ClassesOfModules {
  let found = classesOfLoad.get(modules);
  if (!found) {
    const classes = objcClassNamesInModules(modules).flatMap((name) => {
      const handle = classNamed(name);
      return handle ? [{ name, handle }] : [];
    });
    const bySuperclass = new Map<string, LoadedClass[]>();
    for (const loaded of classes) {
      for (let cls = ObjC.api.class_getSuperclass(loaded.handle); !cls.isNull(); cls = ObjC.api.class_getSuperclass(cls)) {
        const subclasses = bySuperclass.get(cls.toString());
        if (subclasses) subclasses.push(loaded);
        else bySuperclass.set(cls.toString(), [loaded]);
      }
    }
    classesOfLoad.set(modules, (found = { classes, bySuperclass }));
  }
  return found;
}

export type FoundClass = { handle: NativePointer; isSubclass: boolean };

// The lists of all loaded classes, for the lookups of one hook file. To check whether they are outdated takes 2 ms.
export class LoadedClassLists {
  private loadedNames?: readonly string[];
  private subclassIndex?: SubclassIndex;

  get names(): readonly string[] {
    return (this.loadedNames ??= loadedObjcClassNames());
  }

  subclassesOf(objcClass: NativePointer): NativePointer[] {
    return (this.subclassIndex ??= loadedSubclassIndex())(objcClass);
  }
}

// The class with the name or the classes with the pattern of a hook file, and the subclasses of those whose code is there.
export class ClassLookup {
  // Of the name or the pattern, without subclasses.
  readonly classes: NativePointer[] = [];
  private readonly pattern: NamePattern | undefined;
  private readonly found = new Set<string>();
  private readonly withSubclasses = new Set<string>();

  constructor(
    private readonly className: string,
    private readonly needsSubclasses: (objcClass: NativePointer) => boolean,
  ) {
    this.pattern = className.includes("*") ? compileNamePattern(className) : undefined;
  }

  // Whether a module that loads later can have more of them.
  get isOpen(): boolean {
    return this.pattern !== undefined || this.withSubclasses.size > 0;
  }

  // All that are loaded. Keyed by the address.
  findLoaded(lists: LoadedClassLists): Map<string, FoundClass> {
    const found = new Map<string, FoundClass>();
    const named = this.pattern ? lists.names.filter((name) => this.matches(name)).flatMap((name) => classNamed(name) ?? []) : this.missingClass();
    for (const objcClass of named) this.addClass(objcClass, found);
    for (const objcClass of this.classes) {
      if (!this.withSubclasses.has(objcClass.toString())) continue;
      for (const subclass of lists.subclassesOf(objcClass)) this.addSubclass(subclass, nameOfClass(subclass), found);
    }
    return found;
  }

  findInModules(modules: readonly Module[]): Map<string, FoundClass> {
    const found = new Map<string, FoundClass>();
    const { classes, bySuperclass } = classesInModules(modules);
    const named = this.pattern ? classes.filter(({ name }) => this.matches(name)).map(({ handle }) => handle) : this.missingClass();
    for (const objcClass of named) this.addClass(objcClass, found);
    for (const superclass of this.withSubclasses) {
      for (const { name, handle } of bySuperclass.get(superclass) ?? []) this.addSubclass(handle, name, found);
    }
    return found;
  }

  private missingClass(): NativePointer[] {
    const objcClass = this.classes.length === 0 ? classNamed(this.className) : undefined;
    return objcClass ? [objcClass] : [];
  }

  private matches(name: string): boolean {
    return this.pattern!.test(name) && !isObservedClass(name);
  }

  private addClass(handle: NativePointer, found: Map<string, FoundClass>): void {
    const key = handle.toString();
    if (this.found.has(key)) return;
    this.found.add(key);
    this.classes.push(handle);
    if (this.needsSubclasses(handle)) this.withSubclasses.add(key);
    found.set(key, { handle, isSubclass: false });
  }

  private addSubclass(handle: NativePointer, name: string, found: Map<string, FoundClass>): void {
    const key = handle.toString();
    if (this.found.has(key) || isObservedClass(name)) return;
    this.found.add(key);
    found.set(key, { handle, isSubclass: true });
  }
}
