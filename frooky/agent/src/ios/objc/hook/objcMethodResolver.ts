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
import type { ClassMethod } from "../objcClassMethods";
import { findMethod, methodsOf, overrideOf, ownMethodsOf } from "../objcClassMethods";

export type FoundClasses = {
  // Those with the name or the pattern of the hook file.
  classes: readonly NativePointer[];
  // Others that extend one of `allClasses` that needs them.
  subclasses: readonly NativePointer[];
  // Also those that were found before.
  allClasses: readonly NativePointer[];
};

export type ResolvedMethod = {
  name: string;
  method: NativePointer;
  // The class that has the method itself, its metaclass for a class method.
  holder: NativePointer;
  // The classes of the hook file that only inherit it: the hook is for the calls on their objects.
  inheritedBy?: string[];
};

type ObjcMethodDeclaration = Pick<ObjcHookDeclaration, "objcClass" | "method" | "includeSubclasses">;

// A hook is on the code that the class of the hook file runs: its own, or the closest one that it inherits. An abstract class of Apple
// stands for all classes below it, so their versions of the method are hooked too. With `includeSubclasses`, every class does.
export function resolveObjcMethods(found: FoundClasses, declaration: ObjcMethodDeclaration): ResolvedMethod[] {
  const resolution = new MethodResolution(found, declaration);
  for (const objcClass of found.classes) resolution.hookClass(objcClass);
  for (const subclass of found.subclasses) resolution.hookSubclass(subclass);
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
  return namesOf(method).every((name) => !findMethod(objcClass, name));
}

class MethodResolution {
  // By the address of the method, as several classes can inherit the same one.
  private readonly resolved = new Map<string, ResolvedMethod>();
  private readonly pattern: NamePattern | undefined;
  private readonly names: readonly string[];
  private readonly methodsByClass = new Map<string, Map<string, ClassMethod>>();
  private readonly allClasses: ReadonlySet<string>;
  private readonly inheritedCounts = new Map<string, number>();
  private readonly withSubclasses = new Map<string, boolean>();

  constructor(
    found: FoundClasses,
    private readonly declaration: ObjcMethodDeclaration,
  ) {
    this.names = namesOf(declaration.method);
    if (declaration.method.includes("*")) {
      const patterns = this.names.map(compileNamePattern);
      this.pattern = { test: (name) => patterns.some((pattern) => pattern.test(name)) };
    }
    this.allClasses = new Set(found.allClasses.map(String));
  }

  hookClass(objcClass: NativePointer): void {
    const methods = [...this.methodsOf(objcClass)];
    const own = methods.filter(([, { isOwn }]) => isOwn);
    // A selector without `-` or `+` is both methods that the class has itself, but only one that it inherits.
    const selected = this.pattern ? methods : own.length > 0 ? own : methods.slice(0, 1);
    const hookedSuperclasses = this.hookedSuperclassesOf(objcClass);
    for (const [name, { method, holder, isOwn }] of selected) {
      if (isOwn) this.add(name, method, holder);
      else if (!hookedSuperclasses.has(nameOfClass(holder))) this.addInherited(name, method, holder, nameOfClass(objcClass));
    }
  }

  hookSubclass(subclass: NativePointer): void {
    const wanted = this.superclassesOf(subclass)
      .filter((superclass) => this.allClasses.has(superclass.toString()) && this.needsSubclasses(superclass))
      .map((superclass) => this.methodsOf(superclass));
    if (wanted.length === 0) return;
    const isWanted = (name: string) => wanted.some((methods) => methods.has(name));
    const holderOf = (name: string): NativePointer => (name[0] === "+" ? ObjC.api.object_getClass(subclass) : subclass);
    const inherited = this.pattern ? [] : this.names.filter(isWanted);
    for (const name of inherited) {
      const method = overrideOf(subclass, name);
      if (method) this.add(name, method, holderOf(name));
    }
    if (inherited.length > 0) return;
    const isHooked = this.pattern ? isWanted : (name: string) => this.names.includes(name);
    for (const [name, method] of ownMethodsOf(subclass)) if (isHooked(name)) this.add(name, method, holderOf(name));
  }

  finish(): ResolvedMethod[] {
    const { objcClass, method } = this.declaration;
    for (const [superclass, count] of this.inheritedCounts) {
      const methods = this.pattern ? `${plural(count, "method")} that ${count === 1 ? "matches" : "match"} '${method}'` : `'${method}'`;
      logger.info(
        objcClass.includes("*")
          ? `Classes that match '${objcClass}' inherit ${methods} from '${superclass}'. Only the calls on these classes and their subclasses are recorded.`
          : `'${objcClass}' inherits ${methods} from '${superclass}'. Only the calls on '${objcClass}' and its subclasses are recorded.`,
      );
    }
    return [...this.resolved.values()];
  }

  // Those that the hook file means, also inherited ones.
  private methodsOf(objcClass: NativePointer): Map<string, ClassMethod> {
    const key = objcClass.toString();
    let methods = this.methodsByClass.get(key);
    if (!methods) {
      const found = this.pattern
        ? [...methodsOf(objcClass)].filter(([name]) => this.pattern!.test(name))
        : this.names.flatMap((name): [string, ClassMethod][] => {
            const method = findMethod(objcClass, name);
            return method ? [[name, method]] : [];
          });
      this.methodsByClass.set(key, (methods = new Map(found)));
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

  // The names of the superclasses whose methods are hooked for these objects already, as the class pattern matches a superclass too.
  private hookedSuperclassesOf(objcClass: NativePointer): ReadonlySet<string> {
    if (this.allClasses.size < 2) return new Set();
    const superclasses = this.superclassesOf(objcClass);
    const nearest = superclasses.findIndex((superclass) => this.allClasses.has(superclass.toString()));
    return new Set(nearest === -1 ? [] : superclasses.slice(nearest).map(nameOfClass));
  }

  // For the calls on every object that runs this code.
  private add(name: string, method: NativePointer, holder: NativePointer): void {
    this.resolved.set(method.toString(), { name, method, holder });
  }

  private addInherited(name: string, method: NativePointer, holder: NativePointer, objcClass: string): void {
    const key = method.toString();
    const known = this.resolved.get(key);
    if (known) {
      known.inheritedBy?.push(objcClass);
      return;
    }
    this.resolved.set(key, { name, method, holder, inheritedBy: [objcClass] });
    const superclass = nameOfClass(holder);
    this.inheritedCounts.set(superclass, (this.inheritedCounts.get(superclass) ?? 0) + 1);
  }
}
