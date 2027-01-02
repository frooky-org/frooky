import ObjC from "frida-objc-bridge";
import type { ObjcHookDeclaration } from "../../../shared/hook/hookDeclaration";
import { parseObjcMethodName } from "../../../shared/input/inputObjcHookCollection";
import { logger } from "../../../shared/logger";
import type { NamePattern } from "../../../shared/namePattern";
import { compileNamePattern } from "../../../shared/namePattern";
import { plural } from "../../../shared/utils";
import { nameOfClass } from "../decoders/helpers/objcClassInfo";
import { isAbstractClass } from "../objcAbstractClasses";
import { isNSObject } from "../objcClasses";
import { methodNamesOf } from "../objcProtocols";
import type { ClassMethod } from "../objcClassMethods";
import { MethodFinder, methodsOf, overrideOf, ownMethodsOf } from "../objcClassMethods";
import type { FoundClass } from "../objcClasses";

export type FoundClasses = {
  found: readonly FoundClass[];
  // By the name, the pattern or the protocol of the hook file, also those that were found before.
  allClasses: readonly NativePointer[];
  protocol?: ObjC.Protocol;
};

export type ResolvedMethod = {
  name: string;
  method: NativePointer;
  // The class that has the method itself, its metaclass for a class method.
  holder: NativePointer;
  // The classes of the hook file that only inherit it: the hook is for the calls on their objects.
  inheritedBy?: string[];
  // Of the event: what the hook file means, or the pattern if only the object of a call says which class it is.
  objcClass: string;
};

type ObjcMethodDeclaration = Pick<ObjcHookDeclaration, "objcClass" | "method" | "includeSubclasses">;

// A hook is on the code that the class of the hook file runs: its own, or the closest one that it inherits. A protocol and an abstract class
// of Apple stand for all classes below them, so their versions of the method are hooked too. With `includeSubclasses`, every class does.
export function resolveObjcMethods(classes: FoundClasses, declaration: ObjcMethodDeclaration): ResolvedMethod[] {
  const resolution = new MethodResolution(classes, declaration);
  for (const { handle, by } of classes.found) {
    if (by === "name") resolution.hookClass(handle);
    else if (by === "protocol") resolution.hookImplementing(handle);
    else resolution.hookSubclass(handle);
  }
  return resolution.finish();
}

// With the kinds that a selector without `-` or `+` can have.
function namesOf(method: string): string[] {
  const { kind, selector } = parseObjcMethodName(method);
  return (kind ? [kind] : (["-", "+"] as const)).map((prefix) => `${prefix} ${selector}`);
}

// Whether the versions of the subclasses are hooked too. A class can also declare a method that only its subclasses implement, which the
// runtime doesn't know. Never those of NSObject, which nearly every class extends.
export function needsSubclasses(
  objcClass: NativePointer,
  { objcClass: declared, method, includeSubclasses = false }: ObjcMethodDeclaration,
): boolean {
  if (isNSObject(objcClass)) return false;
  if (includeSubclasses || isAbstractClass(objcClass)) return true;
  if (declared.includes("*") || method.includes("*")) return false;
  return namesOf(method).every((name) => !new MethodFinder(name).findOrAsk(objcClass));
}

type Methods = ReadonlyMap<string, ClassMethod>;
type Finders = readonly (readonly [string, MethodFinder])[];

const findersOf = (names: readonly string[]): Finders => names.map((name) => [name, new MethodFinder(name)]);

function findAll(finders: Finders, find: (finder: MethodFinder) => ClassMethod | undefined): Methods {
  const methods = new Map<string, ClassMethod>();
  for (const [name, finder] of finders) {
    const method = find(finder);
    if (method) methods.set(name, method);
  }
  return methods;
}

class MethodResolution {
  // By the address of the method, as several classes can inherit the same one.
  private readonly resolved = new Map<string, ResolvedMethod>();
  private readonly pattern: NamePattern | undefined;
  private readonly names: readonly string[];
  private readonly finders: Finders;
  // For a pattern of methods, those that the protocol declares.
  private readonly protocolFinders: Finders;
  private readonly methodsByClass = new Map<string, Methods>();
  private readonly allClasses: ReadonlySet<string>;
  private readonly isClassPattern: boolean;
  private readonly protocolName: string | undefined;
  private readonly inheritedCounts = new Map<string, number>();
  private readonly withSubclasses = new Map<string, boolean>();

  constructor(
    { allClasses, protocol }: FoundClasses,
    private readonly declaration: ObjcMethodDeclaration,
  ) {
    this.names = namesOf(declaration.method);
    this.finders = this.protocolFinders = findersOf(this.names);
    if (declaration.method.includes("*")) {
      const patterns = this.names.map(compileNamePattern);
      this.pattern = { test: (name) => patterns.some((pattern) => pattern.test(name)) };
      this.protocolFinders = findersOf(protocol ? methodNamesOf(protocol).filter((name) => this.pattern!.test(name)) : []);
    }
    this.allClasses = new Set(allClasses.map(String));
    this.isClassPattern = declaration.objcClass.includes("*");
    this.protocolName = protocol?.name;
  }

  hookClass(objcClass: NativePointer): void {
    this.hookMethods(objcClass, this.methodsOf(objcClass));
  }

  // Only what the protocol declares or the hook file names, as the class has other methods too.
  hookImplementing(objcClass: NativePointer): void {
    this.hookMethods(
      objcClass,
      findAll(this.protocolFinders, (finder) => finder.find(objcClass)),
    );
  }

  private hookMethods(objcClass: NativePointer, methods: Methods): void {
    const all = [...methods];
    const own = all.filter(([, { isOwn }]) => isOwn);
    // A selector without `-` or `+` is both methods that the class has itself, but only one that it inherits.
    const selected = this.pattern ? all : own.length > 0 ? own : all.slice(0, 1);
    let hookedSuperclasses: ReadonlySet<string> | undefined;
    for (const [name, { method, holder, isOwn }] of selected) {
      if (isOwn) this.add(name, method, holder, this.protocolName ?? nameOfClass(objcClass));
      else if (!(hookedSuperclasses ??= this.hookedSuperclassesOf(objcClass)).has(nameOfClass(holder))) {
        this.addInherited(name, method, holder, nameOfClass(objcClass));
      }
    }
  }

  hookSubclass(subclass: NativePointer): void {
    const wanted = this.superclassesOf(subclass)
      .filter((superclass) => this.allClasses.has(superclass.toString()) && this.needsSubclasses(superclass))
      .map((superclass) => ({ superclass, methods: this.methodsOf(superclass) }));
    if (wanted.length === 0) return;
    // The closest one, as the runtime doesn't know a method that only the subclasses implement.
    const superclassWith = (name: string) => wanted.find(({ methods }) => methods.has(name)) ?? wanted[0];
    const isWanted = (name: string) => wanted.some(({ methods }) => methods.has(name));
    const add = (name: string, method: NativePointer) =>
      this.add(name, method, holderOf(name), this.protocolName ?? nameOfClass(superclassWith(name).superclass));
    const holderOf = (name: string): NativePointer => (name[0] === "+" ? ObjC.api.object_getClass(subclass) : subclass);
    const inherited = this.pattern ? [] : this.names.filter(isWanted);
    for (const name of inherited) {
      const method = overrideOf(subclass, name);
      if (method) add(name, method);
    }
    if (inherited.length > 0) return;
    const isHooked = this.pattern ? isWanted : (name: string) => this.names.includes(name);
    for (const [name, method] of ownMethodsOf(subclass)) if (isHooked(name)) add(name, method);
  }

  finish(): ResolvedMethod[] {
    const { objcClass, method } = this.declaration;
    const classes = this.isClassPattern ? `Classes that match '${objcClass}'` : this.protocolName && `Classes that implement '${objcClass}'`;
    for (const [superclass, count] of this.inheritedCounts) {
      const methods = this.pattern ? `${plural(count, "method")} that ${count === 1 ? "matches" : "match"} '${method}'` : `'${method}'`;
      logger.info(
        classes
          ? `${classes} inherit ${methods} from '${superclass}'. Only the calls on these classes and their subclasses are recorded.`
          : `'${objcClass}' inherits ${methods} from '${superclass}'. Only the calls on '${objcClass}' and its subclasses are recorded.`,
      );
    }
    return [...this.resolved.values()];
  }

  // Those that the hook file means, also inherited ones.
  private methodsOf(objcClass: NativePointer): Methods {
    const key = objcClass.toString();
    let methods = this.methodsByClass.get(key);
    if (!methods) {
      methods = this.pattern
        ? new Map([...methodsOf(objcClass)].filter(([name]) => this.pattern!.test(name)))
        : findAll(this.finders, (finder) => (this.isClassPattern ? finder.find(objcClass) : finder.findOrAsk(objcClass)));
      this.methodsByClass.set(key, methods);
    }
    return methods;
  }

  private needsSubclasses(objcClass: NativePointer): boolean {
    const key = objcClass.toString();
    let needed = this.withSubclasses.get(key);
    if (needed === undefined) this.withSubclasses.set(key, (needed = needsSubclasses(objcClass, this.declaration)));
    return needed;
  }

  private superclassesOf(objcClass: NativePointer): NativePointer[] {
    const { class_getSuperclass } = ObjC.api;
    const superclasses: NativePointer[] = [];
    for (let cls: NativePointer = class_getSuperclass(objcClass); !cls.isNull(); cls = class_getSuperclass(cls)) superclasses.push(cls);
    return superclasses;
  }

  // The names of the superclasses whose methods are hooked for these objects already, as the class pattern matches a superclass too, or as
  // this one implements the protocol too.
  private hookedSuperclassesOf(objcClass: NativePointer): ReadonlySet<string> {
    if (this.allClasses.size < 2) return new Set();
    const superclasses = this.superclassesOf(objcClass);
    const nearest = superclasses.findIndex((superclass) => this.allClasses.has(superclass.toString()));
    return new Set(nearest === -1 ? [] : superclasses.slice(nearest).map(nameOfClass));
  }

  // For the calls on every object that runs this code.
  private add(name: string, method: NativePointer, holder: NativePointer, objcClass: string): void {
    this.resolved.set(method.toString(), { name, method, holder, objcClass });
  }

  private addInherited(name: string, method: NativePointer, holder: NativePointer, objcClass: string): void {
    const key = method.toString();
    const known = this.resolved.get(key);
    if (known) {
      known.inheritedBy?.push(objcClass);
      return;
    }
    const named = this.isClassPattern ? this.declaration.objcClass : (this.protocolName ?? objcClass);
    this.resolved.set(key, { name, method, holder, inheritedBy: [objcClass], objcClass: named });
    const superclass = nameOfClass(holder);
    this.inheritedCounts.set(superclass, (this.inheritedCounts.get(superclass) ?? 0) + 1);
  }
}
