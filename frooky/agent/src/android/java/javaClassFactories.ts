import Java from "frida-java-bridge";
import { lazy } from "../../shared/cache";
import { classNameCandidates } from "../../shared/input/inputJavaNames";

// Not `factory.loader`: for a parent of the app's class loader, the bridge returns the factory of the app's one.
type KnownLoader = { loader: Java.Wrapper; factory: Java.ClassFactory };
const loadersByHashCode = new Map<number, KnownLoader[]>();
const javaSystem = lazy(() => Java.use("java.lang.System"));

// Retain each loader once on first sight so local-ref arguments don't dangle without allocating a new JNI global ref
// for loaders already seen.
export function classFactoryOf(loader: Java.Wrapper | null): Java.ClassFactory {
  if (loader === null) return Java.classFactory;
  const hashCode = javaSystem().identityHashCode(loader) as number;
  const find = () => loadersByHashCode.get(hashCode)?.find((known) => known.loader.$isSameObject(loader) as boolean);
  const known = find();
  if (known) return known.factory;

  const retained = Java.retain(loader);
  const factory = Java.ClassFactory.get(retained);
  // Another thread may have added it while the JNI calls above released the JS lock.
  if (!find()) loadersByHashCode.set(hashCode, [...(loadersByHashCode.get(hashCode) ?? []), { loader: retained, factory }]);
  else if (factory.loader !== retained) retained.$dispose();
  return factory;
}

// Uses a class by its name in a hook file, where a nested class can be written `Outer.Inner`.
export function useDeclaredClass(factory: Java.ClassFactory, name: string): Java.Wrapper {
  let notFound: unknown;
  for (const candidate of classNameCandidates(name)) {
    try {
      return factory.use(candidate);
    } catch (e) {
      notFound ??= e;
    }
  }
  throw notFound;
}
