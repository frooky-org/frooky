import type Java from "frida-java-bridge";
import type { Param } from "../../../shared/decoders/framework/decodable";
import type { MethodType } from "../../../shared/hook/hook";
import { runAsHookCode } from "../../../shared/hook/hookCodeGuard";
import type { JavaHookDeclaration } from "../../../shared/hook/hookDeclaration";
import { SameHookCalls, sameHookCallsOf } from "../../../shared/hook/sameHookCalls";
import { paramNameHint } from "../../../shared/input/inputDecodableTypes";
import { isPrimitiveTypeName, isSameTypeName, isTypeNameWithoutPackage } from "../../../shared/input/inputJavaNames";
import { logger } from "../../../shared/logger";
import { logTypeName, logTypeNames } from "../../../shared/logTypeName";
import type { NamePattern } from "../../../shared/namePattern";
import { compileNamePattern } from "../../../shared/namePattern";
import { errorMessage, plural } from "../../../shared/utils";
import type { JavaDecodable } from "../decoders/framework/javaDecoderResolver";
import { superclassesOf, withClassHandle } from "../javaBridgeWorkarounds";
import {
  interfacesOf,
  isAbstractMethod,
  isAbstractType,
  isBridgeMethod,
  isFinalClass,
  isHookable,
  isInterface,
  isObjectClass,
  isOverridableMethod,
  isStaticMethod,
  membersNamed,
  methodNamesOf,
  ownMethodNames,
  ownOverloads,
  parameterTypesOf,
} from "../javaTypes";
import { deleteGlobalRef, isAssignableFrom, isSameObject, newGlobalRef } from "../jni";
import { findBlockedMethod, warnBlockedMethod } from "./javaBlockedMethods";
import type { FoundClasses } from "./javaClassResolver";
import type { JavaHook } from "./javaHook";
import { compiledNamesOf, CONTINUATION, hasHash } from "../../kotlin/kotlinMethods";

// A hook is on the code that the type of the hook file runs: its own, or the closest one that it inherits. An interface or an abstract
// class has no objects of its own, so it stands for all classes below it, and their versions of the method are hooked too. With
// `includeSubclasses`, every class does.
export function resolveMethodHooks(found: FoundClasses, declaration: JavaHookDeclaration): JavaHook[] | null {
  return runAsHookCode(() => {
    const resolution = new MethodResolution(found, declaration);
    for (const type of found.types) resolution.hookType(type);
    for (const subtype of found.subtypes) resolution.hookSubtype(subtype);
    return resolution.finish();
  });
}

// Whether the classes below can have versions of a hooked method that are hooked too, also classes that aren't loaded yet.
export function needsSubtypes(type: Java.Wrapper, declaration: JavaHookDeclaration): boolean {
  if (!standsForSubtypes(type, declaration)) return false;
  const hasOverridable = (name: string) => {
    try {
      return name !== CONSTRUCTOR && overridableMembers(type, name, declaration).length > 0;
    } catch {
      return false;
    }
  };
  return runAsHookCode(() => [...methodNamesFor(type, declaration)].some(hasOverridable));
}

const standsForSubtypes = (type: Java.Wrapper, { includeSubclasses = false }: JavaHookDeclaration): boolean =>
  !isObjectClass(type) && !isFinalClass(type) && (includeSubclasses || isAbstractType(type));

const CONSTRUCTOR = "$init";

const patternOf = ({ method }: JavaHookDeclaration): NamePattern | undefined => (method.includes("*") ? compileNamePattern(method) : undefined);

function methodNamesFor(type: Java.Wrapper, declaration: JavaHookDeclaration, pattern = patternOf(declaration)): ReadonlySet<string> {
  return new Set(
    pattern ? [...methodNamesOf(type)].filter((name) => pattern.test(name)) : [declaration.method, ...compiledNamesOf(type, declaration.method)],
  );
}

// A name stands for all its overloads in Kotlin. With `params`, one with the types of its declaration comes first, which a name with a
// hash doesn't have.
function withoutUnusedNames(type: Java.Wrapper, names: ReadonlySet<string>, { method, params }: JavaHookDeclaration): ReadonlySet<string> {
  if (names.size < 2) return names;
  const members = (name: string) => membersNamed(type, name);
  const others = [...names].filter((name) => name !== method);
  const isDeclared = members(method).length > 0;
  if (!params) return isDeclared ? names : new Set(others);
  const fits = (name: string) => findOverloads(members(name), typesOf(params)).length > 0;
  if (fits(method)) return new Set([method]);
  const fitting = others.filter(fits);
  const unhashed = fitting.filter((name) => !hasHash(name));
  if (fitting.length > 0) return new Set(unhashed.length > 0 ? unhashed : fitting);
  return new Set(isDeclared ? [method] : others);
}

const typesOf = (params: readonly Param[]): string[] => params.map(({ type }) => type);

const sameHookGroups = new WeakMap<JavaHookDeclaration, Map<string, SameHookCalls<JavaHook, NativePointer>>>();

function javaSameHookCalls(
  declaration: JavaHookDeclaration,
  methodType: MethodType,
  methodName: string,
  holder: string,
): SameHookCalls<JavaHook, NativePointer> {
  if (methodType === "instance") {
    return sameHookCallsOf(sameHookGroups, declaration, methodName, () => new SameHookCalls(isSameObject, newGlobalRef, deleteGlobalRef));
  }
  // Without an object, only the class tells an overload from a method of another class, e.g. one of the many `a` of R8.
  return sameHookCallsOf(sameHookGroups, declaration, `${holder}.${methodName}`, () => new SameHookCalls());
}

// A class pattern is compared again with each new class loader, and says once that nothing fits.
const reportedDeclarations = new WeakSet<JavaHookDeclaration>();

function warnOnce(declaration: JavaHookDeclaration, message: string): void {
  if (reportedDeclarations.has(declaration)) return;
  reportedDeclarations.add(declaration);
  logger.warn(message);
}

class MethodResolution {
  // By the hooked method, as several types can inherit the same one.
  private readonly hooks = new Map<string, JavaHook>();
  private readonly names = new Map<Java.Wrapper, ReadonlySet<string>>();
  private readonly pattern: NamePattern | undefined;
  // Whether the hook file names one class and one method, so that a problem with them is worth a warning.
  private readonly isExact: boolean;
  private readonly hasClassPattern: boolean;
  // Whether a type has a method that fits, also if there is no hook for it here.
  private hasMember = false;
  private readonly inheritedCounts = new Map<string, number>();
  private defaultMethod?: Java.Method;
  private readonly errors: string[] = [];

  constructor(
    private readonly found: FoundClasses,
    private readonly declaration: JavaHookDeclaration,
  ) {
    this.pattern = patternOf(declaration);
    this.hasClassPattern = declaration.javaClass.includes("*");
    this.isExact = !this.pattern && !this.hasClassPattern;
  }

  hookType(type: Java.Wrapper): void {
    const log = (message: string) => this.errors.push(message);
    this.reportErrors(type, this.declaration.method, log, () => {
      const hookedElsewhere = this.superclassesWithHooks(type);
      for (const name of this.namesOf(type)) {
        this.reportErrors(type, name, log, () => {
          const members = name === CONSTRUCTOR ? constructorsOf(type) : membersNamed(type, name);
          if (members.length > 0) this.hasMember = true;
          else if (this.isExact) this.warnNoMethod(type);
          for (const member of this.select(name, members)) this.hookMember(type, name, member, hookedElsewhere);
        });
      }
    });
  }

  // The version of a class below for the methods of the type.
  hookSubtype(subtype: Java.Wrapper): void {
    this.reportErrors(subtype, this.declaration.method, logger.debug, () => {
      for (const type of this.typesOf(subtype)) {
        const names = this.namesOf(type);
        // The code for an interface can also be in a superclass.
        const withCode = isInterface(type) || !this.pattern ? names : ownMethodNames(subtype).filter((name) => names.has(name));
        for (const name of withCode) this.reportErrors(subtype, name, logger.debug, () => this.hookImplementation(type, subtype, name));
      }
    });
  }

  finish(): JavaHook[] | null {
    const { method, javaClass } = this.declaration;
    // The methods of a library that the app only has in part, next to others that are hooked.
    const log = this.hooks.size === 0 && !this.hasClassPattern ? logger.warn : logger.debug;
    for (const message of this.errors) log(message);
    for (const [superclassName, count] of this.inheritedCounts) this.noteInherited(superclassName, count);
    if (this.defaultMethod) {
      const { holder } = this.defaultMethod;
      const overriding = this.found.allTypes.some(isInterface) ? " Only the calls on classes that override it are recorded." : "";
      warnOnce(
        this.declaration,
        `'${method}' is a default method of the interface '${logTypeName(String(holder.$className))}', which frooky can't hook.${overriding}`,
      );
    }
    if (!this.hasMember && !this.isExact && this.found.types.length > 0) {
      warnOnce(
        this.declaration,
        this.hasClassPattern
          ? `Skipping hook for '${method}': no class that matches '${javaClass}' has ${this.pattern ? "a method that matches it" : "this method"}.`
          : `Skipping hook for '${method}': the class '${logTypeName(javaClass)}' has no method that matches it.`,
      );
    }
    return this.hooks.size > 0 ? [...this.hooks.values()] : null;
  }

  // Of the methods to hook.
  private namesOf(type: Java.Wrapper): ReadonlySet<string> {
    let names = this.names.get(type);
    if (!names) {
      names = methodNamesFor(type, this.declaration, this.pattern);
      if (!this.pattern) names = withoutUnusedNames(type, names, this.declaration);
      this.names.set(type, names);
    }
    return names;
  }

  // The names of the superclasses whose methods are hooked for these objects already, as the class pattern matches a superclass too.
  private superclassesWithHooks(type: Java.Wrapper): ReadonlySet<string> {
    if (this.found.allTypes.length < 2) return new Set();
    const matched = new Set(this.found.allTypes.map(({ $className }) => String($className)));
    const names = superclassesOf(type).map(({ $className }) => String($className));
    const nearest = names.findIndex((name) => matched.has(name));
    return new Set(nearest === -1 ? [] : names.slice(nearest));
  }

  private select(name: string, members: Java.Method[]): Java.Method[] {
    const { params } = this.declaration;
    if (!params) return withoutBridgeMethods(members);
    const declaredTypes = typesOf(params);
    const overloads = findOverloads(members, declaredTypes);
    if (overloads.length === 1 || members.length === 0) return overloads;
    const signature = `${name}(${logTypeNames(declaredTypes)})`;
    if (overloads.length > 1) {
      const candidates = overloads.map((overload) => `(${logTypeNames(parameterTypesOf(overload))})`).join(" and ");
      logger.warn(`Skipping overload for method '${signature}'. It fits ${candidates}: write the types with their packages.`);
      return [];
    }
    const hint = paramNameHintOf(params);
    (this.isExact ? logger.warn : logger.debug)(`Skipping overload for method '${signature}'. The overload does not exist.${hint ? ` ${hint}` : ""}`);
    return [];
  }

  private hookMember(type: Java.Wrapper, name: string, member: Java.Method, hookedElsewhere: ReadonlySet<string>): void {
    const [className, holder] = [type, member.holder].map(({ $className }) => String($className));
    if (!isHookable(member)) {
      if (!this.pattern && !isAbstractMethod(member)) this.defaultMethod = member;
      return;
    }
    if (holder === className) {
      this.add(member, name, type);
      return;
    }
    if (hookedElsewhere.has(holder)) return;
    if (isStaticMethod(member)) {
      // No object says which class the call is for.
      if (this.isExact) warnInheritedStatic(className, member, name);
      return;
    }
    this.addInherited(member, name, type);
    this.inheritedCounts.set(holder, (this.inheritedCounts.get(holder) ?? 0) + 1);
  }

  private hookImplementation(type: Java.Wrapper, subtype: Java.Wrapper, name: string): void {
    const wanted = this.overridableMembersOf(type, name);
    if (wanted.length === 0) return;
    const own = implementationsIn(subtype, name, wanted);
    for (const method of own) this.add(method, name, type, this.hasClassPattern ? subtype : type);
    if (own.length > 0 || !isInterface(type)) return;

    // The first class to implement the interface can inherit the code from a superclass that doesn't implement it.
    for (const superclass of superclassesOf(subtype)) {
      if ((this.pattern && isObjectClass(superclass)) || isSubclassOf(superclass, type)) return;
      const inherited = implementationsIn(superclass, name, wanted);
      for (const method of inherited) this.addInherited(method, name, type);
      if (inherited.length > 0) return;
    }
  }

  private readonly overridable = new Map<Java.Wrapper, Map<string, Java.Method[]>>();

  private overridableMembersOf(type: Java.Wrapper, name: string): Java.Method[] {
    let byName = this.overridable.get(type);
    if (!byName) this.overridable.set(type, (byName = new Map()));
    let members = byName.get(name);
    if (!members) byName.set(name, (members = overridableMembers(type, name, this.declaration)));
    return members;
  }

  // The closest first.
  private typesOf(subtype: Java.Wrapper): readonly Java.Wrapper[] {
    const { allTypes } = this.found;
    if (allTypes.length === 1) return allTypes;
    const supertypes = [...new Set([...superclassesOf(subtype), ...interfacesOf(subtype)].map(({ $className }) => String($className)))];
    return supertypes.flatMap((name) => allTypes.filter(({ $className }) => String($className) === name));
  }

  // For the calls on every object that runs this code. If it is the one of several types, the events name the closest.
  private add(method: Java.Method, name: string, type: Java.Wrapper, declaringClass = type): void {
    const known = this.hooks.get(method.handle.toString());
    if (!known) this.create(method, name, declaringClass, { hookedClass: String(type.$className) });
    else if (known.inheritedBy) {
      known.hookedClass = String(type.$className);
      known.inheritedBy = known.isClassPattern = undefined;
    }
  }

  private addInherited(method: Java.Method, name: string, type: Java.Wrapper): void {
    const known = this.hooks.get(method.handle.toString());
    if (!known) {
      // Constants are those of the class in the hook file.
      const declaringClass = this.hasClassPattern ? method.holder : type;
      const hookedClass = this.hasClassPattern ? this.declaration.javaClass : String(type.$className);
      this.create(method, name, declaringClass, { hookedClass, inheritedBy: [type], ...(this.hasClassPattern && { isClassPattern: true }) });
    } else if (known.inheritedBy && !known.inheritedBy.includes(type)) known.inheritedBy = [...known.inheritedBy, type];
  }

  private create(
    method: Java.Method,
    methodName: string,
    declaringClass: Java.Wrapper,
    hookedAs: Pick<JavaHook, "hookedClass" | "inheritedBy" | "isClassPattern">,
  ): void {
    const { declaration } = this;
    const holder = String(method.holder.$className);
    const paramTypes = parameterTypesOf(method);
    const blocked = findBlockedMethod(holder, methodName, paramTypes);
    if (blocked) {
      warnBlockedMethod(holder, methodName, blocked, paramTypes);
      return;
    }
    const returns = buildRetType(method, declaration, declaringClass);
    const methodType = isStaticMethod(method) ? "static" : "instance";
    this.hooks.set(method.handle.toString(), {
      methodName,
      methodType,
      method,
      ...hookedAs,
      sameHookCalls: javaSameHookCalls(declaration, methodType, methodName, holder),
      params: buildParams(method, declaration, declaringClass),
      ...(returns && { returns }),
      hookSettings: declaration.hookSettings,
      decoderSettings: declaration.decoderSettings,
    });
  }

  private warnNoMethod(type: Java.Wrapper): void {
    const { method } = this.declaration;
    const className = logTypeName(String(type.$className));
    if (method !== CONSTRUCTOR) logger.warn(`Skipping hook for '${method}'. This method does not exist in '${className}'.`);
    else if (isInterface(type)) logger.warn(`Skipping hook for '$init'. The interface '${className}' has no constructor: name the class instead.`);
    else logger.warn(`Skipping hook for '$init'. Class '${className}' declares no constructors.`);
  }

  private noteInherited(superclassName: string, count: number): void {
    const { method, javaClass } = this.declaration;
    const methods = this.pattern ? `${plural(count, "method")} that ${count === 1 ? "matches" : "match"} '${method}'` : `'${method}'`;
    const [className, superclass] = [javaClass, superclassName].map(logTypeName);
    const objects = this.hasClassPattern ? `these classes` : `'${className}'`;
    logger.info(
      `${this.hasClassPattern ? `Classes that match '${className}' inherit` : `'${className}' inherits`} ${methods} from '${superclass}'. Only the calls on instances of ${objects} are recorded.`,
    );
  }

  private reportErrors(type: Java.Wrapper, name: string, log: (message: string) => void, resolve: () => void): void {
    try {
      resolve();
    } catch (e) {
      this.hasMember = true;
      const message = errorMessage(e);
      // The bridge leaves out an overload if it can't read its types.
      const reason = message === "No supported overloads" ? "the app doesn't have the type of a parameter or of the return value" : message;
      log(`Skipping hook for '${name}' of '${logTypeName(String(type.$className))}': ${reason}`);
    }
  }
}

// Classes without constructors (Kotlin file facades) cause Frida to fall back to Object.<init>.
function constructorsOf(type: Java.Wrapper): Java.Method[] {
  try {
    if (Array.from(type.class?.getDeclaredConstructors?.() ?? []).length === 0) return [];
  } catch {
    return [];
  }
  return type.$init.overloads;
}

// The methods of a type whose versions in the classes below are hooked too, with the declared parameters.
function overridableMembers(type: Java.Wrapper, name: string, declaration: JavaHookDeclaration): Java.Method[] {
  if (!standsForSubtypes(type, declaration)) return [];
  const members = membersNamed(type, name).filter(isOverridableMethod);
  const { params } = declaration;
  return params ? findOverloads(members, typesOf(params)) : members;
}

function implementationsIn(subtype: Java.Wrapper, name: string, wanted: readonly Java.Method[]): Java.Method[] {
  const signatures = new Set(wanted.map((method) => parameterTypesOf(method).join()));
  const own = ownOverloads(subtype, name).filter((method) => isHookable(method) && !isStaticMethod(method));
  const fits = (method: Java.Method) => signatures.has(parameterTypesOf(method).join());
  const bridges = own.filter((method) => isBridgeMethod(method) && fits(method));
  const implementations = own.filter(
    (method) =>
      !isBridgeMethod(method) &&
      // `compareTo(Uri)` implements `compareTo(Object)` of Comparable through a bridge method.
      (fits(method) || bridges.some((bridge) => bridge.argumentTypes.length === method.argumentTypes.length)),
  );
  return implementations.length > 0 ? implementations : bridges;
}

function isSubclassOf(javaClass: Java.Wrapper, type: Java.Wrapper): boolean {
  return withClassHandle(javaClass, (subclassRef) => withClassHandle(type, (classRef) => isAssignableFrom(subclassRef, classRef)));
}

// A bridge method only calls the method of the same class that it is for.
function withoutBridgeMethods(members: Java.Method[]): Java.Method[] {
  const isBridgeFor = (bridge: Java.Method, method: Java.Method) =>
    method !== bridge &&
    String(method.holder.$className) === String(bridge.holder.$className) &&
    method.argumentTypes.length === bridge.argumentTypes.length &&
    !isBridgeMethod(method);
  return members.filter((member) => !isBridgeMethod(member) || !members.some((method) => isBridgeFor(member, method)));
}

function warnInheritedStatic(className: string, method: Java.Method, name: string): void {
  const superclass = logTypeName(String(method.holder.$className));
  logger.warn(
    `Skipping hook for '${name}(${logTypeNames(parameterTypesOf(method))})'. '${logTypeName(className)}' inherits this static method from '${superclass}': hook it there with 'javaClass: ${superclass}'.`,
  );
}

// More than one if a type without its package fits several classes, e.g. `Date`.
function findOverloads(members: readonly Java.Method[], paramTypes: string[]): Java.Method[] {
  const overloads = overloadsWith(members, paramTypes);
  // A `suspend` function can be declared as in Kotlin.
  return overloads.length > 0 ? overloads : overloadsWith(members, [...paramTypes, CONTINUATION]);
}

function overloadsWith(members: readonly Java.Method[], paramTypes: string[]): Java.Method[] {
  const withTypes = (matches: (declared: string, actual: string) => boolean) =>
    members.filter((member) => {
      const types = parameterTypesOf(member);
      return types.length === paramTypes.length && types.every((type, i) => matches(paramTypes[i], type));
    });
  const exact = withTypes((declared, actual) => declared === actual);
  const sameNames = exact.length > 0 ? exact : withTypes(isSameTypeName);
  if (sameNames.length > 0) {
    const nonBridge = sameNames.filter((overload) => !isBridgeMethod(overload));
    return (nonBridge.length > 0 ? nonBridge : sameNames).slice(0, 1);
  }
  const fitting = withTypes((declared, actual) => isSameTypeName(declared, actual) || isTypeNameWithoutPackage(declared, actual));
  const preferred = [...fitting].sort((a, b) => Number(isBridgeMethod(a)) - Number(isBridgeMethod(b)));
  // Bridge methods have the same parameters as the method they call.
  return [...new Map(preferred.reverse().map((overload) => [parameterTypesOf(overload).join(), overload])).values()].reverse();
}

// With the types of the method, as those of the hook file can lack their package.
function buildParams(method: Java.Method, declaration: JavaHookDeclaration, declaringClass: Java.Wrapper): JavaHook["params"] {
  const { params, decoderSettings, settingsByType } = declaration;
  const ofType = { declaringClass, ...(settingsByType && { settingsByType }) };
  if (params) {
    const types = parameterTypesOf(method);
    return params.map((param, i) => ({ ...param, type: types[i], ...ofType }));
  }
  return method.argumentTypes.flatMap((type): (Param & JavaDecodable)[] => {
    if (type.className) return [{ type: type.className, direction: "in", ...ofType, settings: decoderSettings }];
    logger.warn(`No Frida type name for the VM type ${type.name} found.`);
    return [];
  });
}

function buildRetType(
  method: Java.Method,
  { returns, decoderSettings, settingsByType }: JavaHookDeclaration,
  declaringClass: Java.Wrapper,
): JavaHook["returns"] {
  const type = method.returnType.className;
  return type ? { type, declaringClass, ...(settingsByType && { settingsByType }), settings: returns ?? decoderSettings } : undefined;
}

// Classes start with a capital letter, names of parameters don't.
function paramNameHintOf(params: Param[]): string | undefined {
  const lastType = params.at(-1)?.type ?? "";
  if (!/^[a-z_]/.test(lastType) || isPrimitiveTypeName(lastType)) return undefined;
  return paramNameHint(params.map(({ type, name }) => ({ type: logTypeName(type), name })));
}
