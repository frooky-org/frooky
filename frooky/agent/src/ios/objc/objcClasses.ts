import ObjC from "frida-objc-bridge";
import type { NamePattern } from "../../shared/namePattern";
import { compileNamePattern } from "../../shared/namePattern";
import { isAbstractClass } from "./objcAbstractClasses";
import { isObservedClass, nameOfClass } from "./decoders/helpers/objcClassInfo";
import { loadedObjcClassNames } from "./objcBridgeWorkarounds";
import { declaresProtocol, implementsProtocol, protocolNamed } from "./objcProtocols";
import type { SubclassIndex } from "./objcSubclasses";
import { isSearchFaster, loadedSubclassIndex, searchSubclasses, usedSubclassIndex } from "./objcSubclasses";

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

// How the hook file means a class: by its name or a pattern, as one that implements the protocol of this name, or only as a subclass of
// such a class.
export type FoundClass = { handle: NativePointer; by: "name" | "protocol" | "superclass" };

// On an iPhone, each takes ~12 ms, and an index of all classes ~160 ms.
const MAX_SEARCHES = 8;

// The lists of all loaded classes, for the lookups of one hook file. To check whether they are outdated takes 2 ms.
export class LoadedClassLists {
  private usedClasses?: SubclassIndex;
  private searches = 0;
  private loadedNames?: readonly string[];
  private loadedHandles?: readonly NativePointer[];
  private subclassIndex?: SubclassIndex;

  get names(): readonly string[] {
    return (this.loadedNames ??= loadedObjcClassNames());
  }

  subclassesOf(objcClass: NativePointer): NativePointer[] {
    // The search can miss a class that isn't used yet, which is only possible below classes such as UIViewController.
    if (this.searches < MAX_SEARCHES && isAbstractClass(objcClass) && isSearchFaster()) {
      this.searches++;
      this.usedClasses ??= usedSubclassIndex();
      if (this.usedClasses) return searchSubclasses(objcClass, this.usedClasses);
    }
    return (this.subclassIndex ??= loadedSubclassIndex())(objcClass);
  }

  implementing(protocol: ObjC.Protocol): NativePointer[] {
    this.loadedHandles ??= loadedClassHandles();
    return this.loadedHandles.filter((objcClass) => declaresProtocol(objcClass, protocol)).flatMap((each) => [each, ...this.subclassesOf(each)]);
  }
}

function loadedClassHandles(): NativePointer[] {
  const { objc_getClassList } = ObjC.api;
  const size: number = objc_getClassList(NULL, 0);
  const list = Memory.alloc(Math.max(size, 1) * Process.pointerSize);
  // Another thread can register a class meanwhile, which has no place in the list.
  const count = Math.min(size, objc_getClassList(list, size));
  return Array.from({ length: count }, (_, i) => list.add(i * Process.pointerSize).readPointer());
}

// The class with the name or the classes with the pattern of a hook file, those that implement the protocol with the name, and the
// subclasses of those whose code is there. A class and a protocol can have the same name, and both count: iOS has a private class
// NSURLSessionDelegate.
export class ClassLookup {
  // By the name, the pattern or the protocol, without subclasses.
  readonly classes: NativePointer[] = [];
  protocol?: ObjC.Protocol;
  private readonly pattern: NamePattern | undefined;
  private readonly found = new Set<string>();
  private readonly withSubclasses = new Set<string>();
  private hasNamedClass = false;

  constructor(
    private readonly className: string,
    private readonly needsSubclasses: (objcClass: NativePointer) => boolean,
  ) {
    this.pattern = className.includes("*") ? compileNamePattern(className) : undefined;
  }

  // Whether a module that loads later can have more of them.
  get isOpen(): boolean {
    return this.pattern !== undefined || this.protocol !== undefined || this.withSubclasses.size > 0;
  }

  // All that are loaded. Keyed by the address.
  findLoaded(lists: LoadedClassLists): Map<string, FoundClass> {
    const found = new Map<string, FoundClass>();
    const named = this.pattern ? lists.names.filter((name) => this.matches(name)).flatMap((name) => classNamed(name) ?? []) : this.missingClass();
    for (const objcClass of named) this.addClass(objcClass, found);
    const protocol = this.findProtocol();
    if (protocol) for (const objcClass of lists.implementing(protocol)) this.addImplementing(objcClass, found);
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
    const protocol = this.findProtocol();
    if (protocol) for (const { handle } of classes) if (implementsProtocol(handle, protocol)) this.addImplementing(handle, found);
    for (const superclass of this.withSubclasses) {
      for (const { name, handle } of bySuperclass.get(superclass) ?? []) this.addSubclass(handle, name, found);
    }
    return found;
  }

  private missingClass(): NativePointer[] {
    const objcClass = this.hasNamedClass ? undefined : classNamed(this.className);
    this.hasNamedClass ||= objcClass !== undefined;
    return objcClass ? [objcClass] : [];
  }

  // The runtime knows it once a module is loaded that uses it.
  private findProtocol(): ObjC.Protocol | undefined {
    return this.pattern ? undefined : (this.protocol ??= protocolNamed(this.className));
  }

  private matches(name: string): boolean {
    return this.pattern!.test(name) && !isObservedClass(name);
  }

  private addClass(handle: NativePointer, found: Map<string, FoundClass>): void {
    if (!this.add({ handle, by: "name" }, found)) return;
    this.classes.push(handle);
    if (this.needsSubclasses(handle)) this.withSubclasses.add(handle.toString());
  }

  private addImplementing(handle: NativePointer, found: Map<string, FoundClass>): void {
    if (!isObservedClass(nameOfClass(handle)) && this.add({ handle, by: "protocol" }, found)) this.classes.push(handle);
  }

  private addSubclass(handle: NativePointer, name: string, found: Map<string, FoundClass>): void {
    if (!isObservedClass(name)) this.add({ handle, by: "superclass" }, found);
  }

  private add(objcClass: FoundClass, found: Map<string, FoundClass>): boolean {
    const key = objcClass.handle.toString();
    if (this.found.has(key)) return false;
    this.found.add(key);
    found.set(key, objcClass);
    return true;
  }
}
