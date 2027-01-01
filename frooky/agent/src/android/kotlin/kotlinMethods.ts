import type Java from "frida-java-bridge";
import { superclassesOf } from "../java/javaBridgeWorkarounds";
import { interfacesOf, isAbstractType, isBootClass, isPublicMethod, isSyntheticMethod, ownMethodNames, ownOverloads } from "../java/javaTypes";

// The last parameter that the compiler adds to a `suspend` function.
export const CONTINUATION = "kotlin.coroutines.Continuation";

// The compiler adds a hash of 5 bytes in Base64 to the name of a function with a value class, e.g. `login-a1B2c3D` for `login(UserId)`.
// No name in Java has a `-`. https://kotlinlang.org/docs/inline-classes.html#mangling
const HASH = /(?<=^[^-]+)-[\w-]{7}$/;
// And the name of the module to an `internal` one, after the hash, e.g. `login$app`, or `login$app_release` with older build tools.
// https://kotlinlang.org/docs/java-to-kotlin-interop.html#visibility
const MODULE = /(?<=^[^$]+)\$[^$]+$/;

const knownCompiledNames = new WeakMap<Java.Wrapper, ReadonlyMap<string, readonly string[]>>();

// Of the methods that have this name in Kotlin, without the name itself.
export function compiledNamesOf(type: Java.Wrapper, method: string): readonly string[] {
  let names = knownCompiledNames.get(type);
  if (!names) knownCompiledNames.set(type, (names = findCompiledNames(type)));
  return (names.get(method) ?? []).filter((name) => !MODULE.test(name) || isInternalFunction(type, name));
}

// The types of its parameters can be others than in Kotlin.
export const hasHash = (name: string): boolean => HASH.test(name.replace(MODULE, ""));

// For a search in DEX files, where a `*` matches any characters.
export const withCompiledNames = (method: string): string[] => (method.includes("*") ? [method] : [method, `${method}-*`, `${method}$*`]);

const appOwnersOf = (type: Java.Wrapper): Java.Wrapper[] =>
  [type, ...superclassesOf(type), ...(isAbstractType(type) ? interfacesOf(type) : [])].filter((owner) => !isBootClass(owner));

function findCompiledNames(type: Java.Wrapper): Map<string, string[]> {
  const names = new Map<string, string[]>();
  if (isBootClass(type)) return names;
  for (const compiled of new Set(appOwnersOf(type).flatMap(ownMethodNames))) {
    const name = compiled.replace(MODULE, "").replace(HASH, "");
    if (name !== compiled) names.set(name, [...(names.get(name) ?? []), compiled]);
  }
  return names;
}

// The compiler writes other methods with a `$` too: `login$default` is synthetic, and a function inside another one is private.
function isInternalFunction(type: Java.Wrapper, name: string): boolean {
  try {
    return appOwnersOf(type).some((owner) => ownOverloads(owner, name).some((method) => isPublicMethod(method) && !isSyntheticMethod(method)));
  } catch {
    // The app doesn't have the type of a parameter, which is reported when the method is hooked.
    return true;
  }
}
