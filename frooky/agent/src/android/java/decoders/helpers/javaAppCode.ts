import Java from "frida-java-bridge";
import { cached } from "../../../../shared/utils";
import { classObjectOf, declaredMembersOf } from "../../javaBridgeWorkarounds";
import { JAVA_OBJECT } from "../../jni";
import { useClassObject, useJavaClass } from "./javaValues";

function superclassObjectsOf(javaClass: Java.Wrapper): Java.Wrapper[] {
  const classes: Java.Wrapper[] = [];
  for (
    let current: Java.Wrapper | null = classObjectOf(javaClass);
    current !== null && current.getName() !== JAVA_OBJECT;
    current = current.getSuperclass()
  ) {
    classes.push(current);
  }
  return classes;
}

// The class, its superclasses and their interfaces, as java.lang.Class objects, each before those that it extends.
export function classHierarchy(javaClass: Java.Wrapper): Java.Wrapper[] {
  const classes = superclassObjectsOf(javaClass);
  const interfaces: Java.Wrapper[] = [];
  const add = (cls: Java.Wrapper) => {
    for (const parent of cls.getInterfaces()) {
      interfaces.push(parent);
      add(parent);
    }
  };
  for (const cls of classes) add(cls);
  const names = interfaces.map((iface) => iface.getName() as string);
  return [...classes, ...interfaces.filter((_, i) => names.lastIndexOf(names[i]) === i)];
}

const superclassesOf = cached((type) => {
  if (type === JAVA_OBJECT) return [];
  const first = useJavaClass(type);
  return [first, ...superclassObjectsOf(first).slice(1).map(useClassObject)];
});

// The class and its superclasses, then its interfaces, each before those that it extends, and java.lang.Object at the end.
export const typeNames = cached((type) => [...classHierarchy(useJavaClass(type)).map((cls) => cls.getName() as string), JAVA_OBJECT]);

// android.webkit is implemented in an app of its own, WebView, which has its own class loader.
function isWebViewLoader(loader: Java.Wrapper): boolean {
  const provider = useJavaClass("android.webkit.WebViewFactory").sProviderInstance.value;
  return provider !== null && Java.cast(provider, useJavaClass(JAVA_OBJECT)).getClass().getClassLoader().equals(loader);
}

function isPlatformClass(javaClass: Java.Wrapper): boolean {
  // Kotlin's standard library is part of the app, but its code is known.
  if (javaClass.$className.startsWith("kotlin.")) return true;
  const classObject = classObjectOf(javaClass);
  // A Proxy can have the class loader of Android, but its methods call the app.
  if (classObject.getSuperclass()?.getName() === "java.lang.reflect.Proxy") return false;
  const loader = classObject.getClassLoader();
  return loader === null || loader.$className === "java.lang.BootClassLoader" || isWebViewLoader(loader);
}

const declaredMethodNames = (javaClass: Java.Wrapper): string[] =>
  declaredMembersOf(javaClass).flatMap(({ name, isMethod }) => (isMethod ? [name] : []));

const methodNames = cached((name) => new Set(superclassesOf(name).flatMap(declaredMethodNames)));

const hasAppCode = cached((key) => {
  const [type, declaredBy] = key.split(" ");
  const classes = superclassesOf(type);
  const platformClass = classes.findIndex(isPlatformClass);
  if (platformClass < 0 || !typeNames(classes[platformClass].$className).includes(declaredBy)) return true;
  // The app can also override a method that the one of the platform calls, as iterator() of an AbstractList calls get().
  const inherited = methodNames(classes[platformClass].$className);
  return classes
    .slice(0, platformClass)
    .flatMap(declaredMethodNames)
    .some((method) => inherited.has(method));
});

// Whether a method that `declaredBy` has can run code of the app for an object of this type.
export const runsAppCode = (type: string, declaredBy: string): boolean => hasAppCode(`${type} ${declaredBy}`);

// Whether the class or one of its superclasses has a toString() of its own. The one of a Proxy isn't: it calls the handler.
export const hasOwnText = cached((type) => methodNames(type).has("toString") && !typeNames(type).includes("java.lang.reflect.Proxy"));
