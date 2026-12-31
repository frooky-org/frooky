import Java from "frida-java-bridge";
import type { Param, RetType } from "../../../shared/decoders/framework/decodable";
import type { MethodType } from "../../../shared/hook/hook";
import type { JavaHookDeclaration } from "../../../shared/hook/hookDeclaration";
import { paramNameHint } from "../../../shared/input/inputDecodableTypes";
import { isPrimitiveTypeName, isSameTypeName, isTypeNameWithoutPackage } from "../../../shared/input/inputJavaNames";
import { logger } from "../../../shared/logger";
import { logTypeName, logTypeNames } from "../../../shared/logTypeName";
import { compileNamePattern } from "../../../shared/namePattern";
import { errorMessage } from "../../../shared/utils";
import { superclassesOf, withClassHandle } from "../javaBridgeWorkarounds";
import { isAbstractMethod, isBridgeMethod, isFinalClass, isInterface, isPrivateMethod } from "../javaSubclasses";
import { arrayLength, deleteGlobalRef, inLocalFrame, isSameObject, JavaMethod, newGlobalRef, readJavaString, visitArray } from "../jni";
import { SameHookCalls, sameHookCallsOf } from "../../../shared/hook/sameHookCalls";
import { findBlockedMethod, warnBlockedMethod } from "./javaBlockedMethods";
import type { JavaHook } from "./javaHook";

const sameHookGroups = new WeakMap<JavaHookDeclaration, Map<string, SameHookCalls<JavaHook, NativePointer>>>();

function javaSameHookCalls(declaration: JavaHookDeclaration, methodType: MethodType, methodName: string): SameHookCalls<JavaHook, NativePointer> {
  return sameHookCallsOf(sameHookGroups, declaration, `${methodType}:${methodName}`, () =>
    methodType === "instance" ? new SameHookCalls(isSameObject, newGlobalRef, deleteGlobalRef) : new SameHookCalls(),
  );
}

export function hasMethodInHierarchy(javaClass: Java.Wrapper, declaration: JavaHookDeclaration): boolean {
  if (isFinalClass(javaClass)) return false;
  if (declaration.method === "$init" || declaration.method.includes("*")) return true;
  const dispatcher: Java.MethodDispatcher | undefined = javaClass[declaration.method];
  if (!dispatcher) {
    return superclassesOf(javaClass).some((superclass) => superclass[declaration.method]);
  }
  if (!declaration.params) return true;
  const declaredTypes = declaration.params.map((param) => param.type);
  return findOverloads(dispatcher, declaredTypes).length > 0 || findInheritedOverloads(javaClass, declaration.method, declaredTypes).length > 0;
}

export function resolveMethodHooks(
  javaClasses: Java.Wrapper[],
  declaration: JavaHookDeclaration,
  baseClassNames?: ReadonlySet<string>,
): JavaHook[] | null {
  const includeSubclasses = Boolean(declaration.includeSubclasses);
  const baseClassName = baseClassNames?.size === 1 ? [...baseClassNames][0] : undefined;
  const pattern = declaration.method.includes("*") ? compileNamePattern(declaration.method) : undefined;
  const classNames = new Set(javaClasses.map((javaClass) => String(javaClass.$className)));
  const hooks: JavaHook[] = [];
  const missingBases: string[] = [];
  // Whether something else than the pattern is the reason for a missing hook.
  let hasOtherReason = false;

  for (const javaClass of javaClasses) {
    const className = String(javaClass.$className);
    const isSubtype = Boolean(includeSubclasses && baseClassNames && !baseClassNames.has(className));
    if (isSubtype && isInterface(javaClass)) continue;
    const declaredOnly = isSubtype ? className : undefined;

    try {
      if (!pattern) {
        const iface = isInterface(javaClass);
        if (declaration.method === "$init" && (iface || isSubtype) && !hasDeclaredConstructors(javaClass)) {
          if (iface && !includeSubclasses) warnNoOwnImplementation(className, "$init", true);
          continue;
        }
        const dispatcher: Java.MethodDispatcher | undefined = javaClass[declaration.method];
        if (!dispatcher && (includeSubclasses || isSubtype)) {
          if (!isSubtype && declaration.method !== "$init") missingBases.push(className);
          continue;
        }
        const method = resolveMethod(javaClass, declaration);
        const inheritedBy = isSubtype ? undefined : iface ? undefined : inheritingClass(javaClass, method, declaration, classNames);
        if (inheritedBy !== null) {
          hooks.push(...resolveOverloads(method, declaration, isSubtype, javaClass, inheritedBy, declaration, declaredOnly, baseClassName));
        }
        if (!isSubtype && !declaration.params && declaration.method !== "$init") {
          hooks.push(...resolveInheritedOverloads(javaClass, method, declaration, classNames));
        }
        continue;
      }

      const methodNames = declaredMethodNames(javaClass).filter((name) => pattern.test(name));
      if (methodNames.length === 0) {
        if (!isSubtype) logger.debug(`No method of class '${logTypeName(className)}' matches '${declaration.method}'.`);
        continue;
      }
      hasOtherReason = true;
      const before = hooks.length;
      for (const methodName of methodNames) {
        const method: Java.MethodDispatcher | undefined = javaClass[methodName];
        if (method) {
          hooks.push(
            ...resolveOverloads(method, { ...declaration, method: methodName }, true, javaClass, undefined, declaration, declaredOnly, baseClassName),
          );
        }
      }
      if (!isSubtype && !includeSubclasses && hooks.length === before) {
        warnNoOwnImplementation(className, declaration.method, isInterface(javaClass));
      }
    } catch (e) {
      hasOtherReason = true;
      const error = errorMessage(e);
      // An error of Java or of the bridge doesn't name the class.
      const message = error.startsWith("Skipping hook")
        ? error
        : `Skipping hook for '${declaration.method}' of '${logTypeName(className)}': ${error}`;
      if (
        isSubtype ||
        ((declaration.javaClass.includes("*") || includeSubclasses) && e instanceof Error && e.message.includes("declares no constructors"))
      ) {
        logger.debug(message);
      } else {
        logger.warn(message);
      }
    }
  }

  if (pattern && !includeSubclasses && !hasOtherReason && javaClasses.length > 0) warnNoMethodMatches(declaration);
  if (hooks.length === 0) {
    for (const baseName of missingBases) {
      logger.warn(
        `Skipping hook for '${declaration.method}'. This method does not exist in '${logTypeName(baseName)}' or its loaded implementations.`,
      );
    }
  }
  return hooks.length > 0 ? hooks : null;
}

const declarationsWithoutMethod = new WeakSet<JavaHookDeclaration>();

// Once, as a class wildcard is searched again in each new class loader.
function warnNoMethodMatches(declaration: JavaHookDeclaration): void {
  if (declarationsWithoutMethod.has(declaration)) return;
  declarationsWithoutMethod.add(declaration);
  const { javaClass, method } = declaration;
  logger.warn(
    javaClass.includes("*")
      ? `Skipping hook for '${method}': no loaded class that matches '${javaClass}' declares a method that matches it.`
      : `Skipping hook for '${method}': the class '${javaClass}' declares no method that matches it.`,
  );
}

const isStaticMethod = (method: Java.Method): boolean => method.type === Java.MethodType.Static;

const hasOwnImplementation = (method: Java.Method): boolean =>
  !isAbstractMethod(method) && (method.type === Java.MethodType.Static || !isInterface(method.holder));

function warnNoOwnImplementation(className: string, method: string, iface: boolean): void {
  logger.warn(
    iface
      ? `Skipping hook for '${method}' on interface '${logTypeName(className)}': interfaces have no implementation of their own; set 'includeSubclasses: true' on the collection to hook its implementations.`
      : `Skipping hook for abstract method '${method}' of '${logTypeName(className)}': abstract methods have no implementation of their own; set 'includeSubclasses: true' on the collection to hook concrete subclasses.`,
  );
}

// Returns `javaClass` if inherited, `undefined` if declared on `javaClass`, or `null` to skip hooking.
function inheritingClass(
  javaClass: Java.Wrapper,
  method: Java.MethodDispatcher,
  declaration: JavaHookDeclaration,
  classNames: Set<string>,
): Java.Wrapper | undefined | null {
  const className = String(javaClass.$className);
  const declaringClass = String(method.holder.$className);
  if (declaringClass === className) return undefined;
  if (classNames.has(declaringClass)) {
    logger.debug(`'${logTypeName(className)}' inherits '${declaration.method}' from '${logTypeName(declaringClass)}', which is hooked too.`);
    return null;
  }
  if (method.overloads.every(isStaticMethod)) {
    warnInheritedStatic(className, declaration.method, declaringClass);
    return null;
  }
  noteInherited(className, declaration.method, declaringClass);
  return javaClass;
}

function noteInherited(className: string, method: string, declaringClass: string): void {
  const hookedClass = logTypeName(className);
  logger.info(
    `'${hookedClass}' inherits '${method}' from '${logTypeName(declaringClass)}'. Only the calls on instances of '${hookedClass}' are recorded.`,
  );
}

function warnInheritedStatic(className: string, method: string, declaringClass: string): void {
  declaringClass = logTypeName(declaringClass);
  logger.warn(
    `Skipping hook for '${method}'. '${logTypeName(className)}' inherits this static method from '${declaringClass}': hook it there with 'javaClass: ${declaringClass}'.`,
  );
}

// More than one if a type without its package fits several classes, e.g. `Date`.
function findOverloads(dispatcher: Java.MethodDispatcher, paramTypes: string[]): Java.Method[] {
  const withTypes = (matches: (declared: string, actual: string) => boolean) =>
    dispatcher.overloads.filter(
      ({ argumentTypes }) =>
        argumentTypes.length === paramTypes.length && argumentTypeNames(argumentTypes).every((type, i) => matches(paramTypes[i], type)),
    );
  const exact = withTypes((declared, actual) => declared === actual);
  const sameNames = exact.length > 0 ? exact : withTypes(isSameTypeName);
  if (sameNames.length > 0) {
    const nonBridge = sameNames.filter((overload) => !isBridgeMethod(overload));
    return (nonBridge.length > 0 ? nonBridge : sameNames).slice(0, 1);
  }
  const fitting = withTypes((declared, actual) => isSameTypeName(declared, actual) || isTypeNameWithoutPackage(declared, actual));
  const preferred = [...fitting].sort((a, b) => Number(isBridgeMethod(a)) - Number(isBridgeMethod(b)));
  // Bridge methods have the same parameters as the method they call.
  return [...new Map(preferred.reverse().map((overload) => [argumentTypeNames(overload.argumentTypes).join(), overload])).values()].reverse();
}

// Of the nearest superclass that has one with these types.
function findInheritedOverloads(javaClass: Java.Wrapper, methodName: string, paramTypes: string[]): Java.Method[] {
  for (const superclass of superclassesOf(javaClass)) {
    const dispatcher: Java.MethodDispatcher | undefined = superclass[methodName];
    const overloads = dispatcher ? findOverloads(dispatcher, paramTypes) : [];
    if (overloads.length > 0) return overloads;
  }
  return [];
}

// `nearest` has the overloads of the first class with the method. An object also has those of the superclasses above it that no
// class below them overrides.
function resolveInheritedOverloads(
  javaClass: Java.Wrapper,
  nearest: Java.MethodDispatcher,
  declaration: JavaHookDeclaration,
  classNames: ReadonlySet<string>,
): JavaHook[] {
  const { method: methodName } = declaration;
  const className = String(javaClass.$className);
  const typesOf = (overload: Java.Method) => argumentTypeNames(overload.argumentTypes);
  const known = new Set(nearest.overloads.map((overload) => typesOf(overload).join()));
  const hooks: JavaHook[] = [];
  for (const superclass of superclassesOf(javaClass)) {
    const superclassName = String(superclass.$className);
    // Its hooks record the calls on this class too, also those of the methods that it inherits.
    if (classNames.has(superclassName)) break;
    const dispatcher: Java.MethodDispatcher | undefined = superclass[methodName];
    // A superclass that only inherits the method has the dispatcher of the one that declares it, which comes later.
    if (!dispatcher || String(dispatcher.holder.$className) !== superclassName) continue;
    const added = dispatcher.overloads.filter((overload) => !known.has(typesOf(overload).join()));
    for (const overload of added) known.add(typesOf(overload).join());
    const inherited = withoutBridgeMethods(added.filter((overload) => hasOwnImplementation(overload) && !isPrivateMethod(overload)));
    const instanceMethods = withoutInheritedStatics(inherited, className, methodName);
    if (instanceMethods.length === 0) continue;
    noteInherited(className, methodName, superclassName);
    hooks.push(...hooksOf(instanceMethods, declaration, declaration, className, javaClass));
  }
  return hooks;
}

function withoutInheritedStatics(overloads: Java.Method[], className: string, methodName: string): Java.Method[] {
  for (const { argumentTypes, holder } of overloads.filter(isStaticMethod)) {
    warnInheritedStatic(className, `${methodName}(${logTypeNames(argumentTypeNames(argumentTypes))})`, String(holder.$className));
  }
  return overloads.filter((overload) => !isStaticMethod(overload));
}

function withoutBridgeMethods(overloads: Java.Method[]): Java.Method[] {
  const nonBridgeOverloads = overloads.filter((javaMethod) => !isBridgeMethod(javaMethod));
  return nonBridgeOverloads.length > 0 ? nonBridgeOverloads : overloads;
}

// Classes without constructors (interfaces, Kotlin file facades) cause Frida to fall back to Object.<init>.
function hasDeclaredConstructors(javaClass: Java.Wrapper): boolean {
  try {
    return Array.from(javaClass.class?.getDeclaredConstructors?.() ?? []).length > 0;
  } catch {
    return false;
  }
}

const getDeclaredMethods = new JavaMethod("java.lang.Class", "getDeclaredMethods", "()[Ljava/lang/reflect/Method;");
const getMethodName = new JavaMethod("java.lang.reflect.Method", "getName", "()Ljava/lang/String;");

// Without a wrapper for each method: the bridge frees their global references only once the JS thread is idle, also after
// $dispose(), and it isn't while hooks are installed. Android ends an app with more than 51,200 of them.
function declaredMethodNames(javaClass: Java.Wrapper): string[] {
  const names = new Set<string>();
  withClassHandle(javaClass, (handle) =>
    inLocalFrame(() => {
      const methods = getDeclaredMethods.call(handle);
      visitArray(methods, 0, arrayLength(methods), (method) => void names.add(readJavaString(getMethodName.call(method), Infinity)));
    }),
  );
  return [...names];
}

function buildParamsFromArgumentTypes(
  argTypes: Java.Type[],
  { decoderSettings, settingsByType }: JavaHookDeclaration,
  declaringClass: string,
): Param[] {
  return argTypes.reduce((params: Param[], type: Java.Type) => {
    if (type.className) {
      params.push({
        type: type.className,
        direction: "in",
        declaringClass,
        ...(settingsByType && { settingsByType }),
        settings: decoderSettings,
      });
    } else {
      logger.warn(`No Frida type name for the VM type ${type.name} found.`);
    }
    return params;
  }, []);
}

function argumentTypeNames(argumentTypes: Java.Type[]): string[] {
  return argumentTypes.map((type) => type.className ?? type.name);
}

function methodTypeOf(method: Java.Method): MethodType {
  return method.type === Java.MethodType.Static ? "static" : "instance";
}

function buildRetType(
  method: Java.Method,
  { returns, decoderSettings, settingsByType }: JavaHookDeclaration,
  declaringClass: string,
): RetType | undefined {
  const type = method.returnType.className;
  return type ? { type, declaringClass, ...(settingsByType && { settingsByType }), settings: returns ?? decoderSettings } : undefined;
}

function resolveMethod(javaClass: Java.Wrapper, declaration: JavaHookDeclaration): Java.MethodDispatcher {
  if (declaration.method === "$init" && !hasDeclaredConstructors(javaClass)) {
    throw Error(`Skipping hook for '$init'. Class '${logTypeName(javaClass.$className)}' declares no constructors.`);
  }
  const resolvedMethod = javaClass[declaration.method];
  if (resolvedMethod) {
    return resolvedMethod;
  } else {
    throw Error(`Skipping hook for '${declaration.method}'. This method does not exist in class '${logTypeName(javaClass.$className)}'.`);
  }
}

function declaringClassOf(
  groupDeclaration: JavaHookDeclaration,
  declaredOnlyClass: string | undefined,
  fallback: Java.Wrapper,
  baseClassName?: string,
): string {
  if (declaredOnlyClass && !groupDeclaration.javaClass.includes("*")) {
    return baseClassName ?? groupDeclaration.javaClass;
  }
  return declaredOnlyClass ?? String(fallback.$className);
}

function resolveOverloads(
  method: Java.MethodDispatcher,
  declaration: JavaHookDeclaration,
  matched: boolean,
  javaClass: Java.Wrapper,
  inheritedBy?: Java.Wrapper,
  groupDeclaration: JavaHookDeclaration = declaration,
  declaredOnlyClass?: string,
  baseClassName?: string,
): JavaHook[] {
  if (declaration.params) {
    const hook = resolveDeclaredOverload(
      method,
      declaration,
      declaration.params,
      matched,
      javaClass,
      inheritedBy,
      groupDeclaration,
      declaredOnlyClass,
      baseClassName,
    );
    return hook ? [hook] : [];
  }
  const scopedOverloads = declaredOnlyClass
    ? method.overloads.filter((javaMethod) => String(javaMethod.holder.$className) === declaredOnlyClass)
    : method.overloads;
  const concreteOverloads = scopedOverloads.filter(hasOwnImplementation);
  if (concreteOverloads.length === 0) {
    if (scopedOverloads.length > 0 && !declaration.includeSubclasses && !matched) {
      warnNoOwnImplementation(String(javaClass.$className), declaration.method, isInterface(javaClass));
    }
    return [];
  }
  const declaringClass = declaringClassOf(groupDeclaration, declaredOnlyClass, inheritedBy ?? method.holder, baseClassName);
  const overloads = withoutBridgeMethods(concreteOverloads);
  return hooksOf(
    inheritedBy ? withoutInheritedStatics(overloads, String(javaClass.$className), declaration.method) : overloads,
    declaration,
    groupDeclaration,
    declaringClass,
    declaredOnlyClass ? undefined : inheritedBy,
  );
}

function hooksOf(
  overloads: Java.Method[],
  declaration: JavaHookDeclaration,
  groupDeclaration: JavaHookDeclaration,
  declaringClass: string,
  inheritedBy: Java.Wrapper | undefined,
): JavaHook[] {
  const { method: methodName, hookSettings, decoderSettings } = declaration;
  const result: JavaHook[] = [];
  for (const javaMethod of overloads) {
    const methodHolder = String(javaMethod.holder.$className);
    const paramTypes = argumentTypeNames(javaMethod.argumentTypes);
    const blocked = findBlockedMethod(methodHolder, methodName, paramTypes);
    if (blocked) {
      warnBlockedMethod(methodHolder, methodName, blocked, paramTypes);
      continue;
    }
    const returns = buildRetType(javaMethod, declaration, declaringClass);
    const methodType = methodTypeOf(javaMethod);
    result.push({
      methodName,
      methodType,
      method: javaMethod,
      inheritedBy,
      sameHookCalls: javaSameHookCalls(groupDeclaration, methodType, methodName),
      params: buildParamsFromArgumentTypes(javaMethod.argumentTypes, declaration, declaringClass),
      ...(returns && { returns }),
      hookSettings,
      decoderSettings,
    });
  }
  return result;
}

// Classes start with a capital letter, names of parameters don't.
function javaParamNameHint(params: Param[]): string | undefined {
  const lastType = params.at(-1)?.type ?? "";
  if (!/^[a-z_]/.test(lastType) || isPrimitiveTypeName(lastType)) return undefined;
  return paramNameHint(params.map(({ type, name }) => ({ type: logTypeName(type), name })));
}

function resolveDeclaredOverload(
  method: Java.MethodDispatcher,
  declaration: JavaHookDeclaration,
  declaredParams: Param[],
  matched: boolean,
  javaClass: Java.Wrapper,
  inheritedBy?: Java.Wrapper,
  groupDeclaration: JavaHookDeclaration = declaration,
  declaredOnlyClass?: string,
  baseClassName?: string,
): JavaHook | undefined {
  // Keep the declared name (e.g. "$init"), since Frida names constructor Method objects after the class.
  const { method: methodName, hookSettings, decoderSettings, settingsByType } = declaration;
  const className = String(javaClass.$className);
  const declaredTypes = declaredParams.map((param) => param.type);
  const signature = `${methodName}(${logTypeNames(declaredTypes)})`;
  let overloads = findOverloads(method, declaredTypes);
  if (declaredOnlyClass) {
    overloads = overloads.filter((overload) => String(overload.holder.$className) === declaredOnlyClass && hasOwnImplementation(overload));
    if (overloads.length === 0) return undefined;
  }
  // Wildcard patterns only match methods declared by the class itself.
  if (overloads.length === 0 && !matched && !declaredOnlyClass && methodName !== "$init") {
    overloads = findInheritedOverloads(javaClass, methodName, declaredTypes);
  }
  if (overloads.length === 0) {
    if (!declaredOnlyClass) {
      const hint = javaParamNameHint(declaredParams);
      (matched ? logger.debug : logger.warn)(`Skipping overload for method '${signature}'. The overload does not exist.${hint ? ` ${hint}` : ""}`);
    }
    return undefined;
  }
  if (overloads.length > 1) {
    const candidates = overloads.map(({ argumentTypes }) => `(${logTypeNames(argumentTypeNames(argumentTypes))})`).join(" and ");
    logger.warn(`Skipping overload for method '${signature}'. It fits ${candidates}: write the types with their packages.`);
    return undefined;
  }
  const [overload] = overloads;
  const overloadClass = String(overload.holder.$className);
  if (!hasOwnImplementation(overload)) {
    if (!declaration.includeSubclasses && !matched) {
      warnNoOwnImplementation(className, signature, isInterface(javaClass));
    }
    return undefined;
  }
  const overloadTypes = argumentTypeNames(overload.argumentTypes);
  const blocked = findBlockedMethod(overloadClass, methodName, overloadTypes);
  if (blocked) {
    warnBlockedMethod(overloadClass, methodName, blocked, overloadTypes);
    return undefined;
  }
  const inherited = !declaredOnlyClass && overloadClass !== className;
  if (inherited && isStaticMethod(overload)) {
    warnInheritedStatic(className, signature, overloadClass);
    return undefined;
  }
  if (inherited && overloadClass !== method.holder.$className) noteInherited(className, signature, overloadClass);
  const declaringClass = declaringClassOf(
    groupDeclaration,
    declaredOnlyClass,
    inherited ? (inheritedBy ?? javaClass) : overload.holder,
    baseClassName,
  );
  const returns = buildRetType(overload, declaration, declaringClass);
  const methodType = methodTypeOf(overload);
  return {
    methodName,
    methodType,
    method: overload,
    inheritedBy: inherited ? (inheritedBy ?? javaClass) : undefined,
    sameHookCalls: javaSameHookCalls(groupDeclaration, methodType, methodName),
    params: declaredParams.map((param, i) => ({
      ...param,
      type: overloadTypes[i],
      declaringClass,
      ...(settingsByType && { settingsByType }),
    })),
    ...(returns && { returns }),
    hookSettings,
    decoderSettings,
  };
}
