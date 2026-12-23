import Java from "frida-java-bridge";
import type { Member } from "../../../shared/decoders/valueReader";
import { cached } from "../../../shared/utils";
import { JAVA_OBJECT } from "../jni";
import { javaFields } from "./javaMembers";
import { useJavaClass } from "./javaValues";

const classOf = (name: string): Java.Wrapper => useJavaClass(name).class;

const superclassesOf = cached((type) => {
  const names: string[] = [];
  for (let current: Java.Wrapper | null = classOf(type); current !== null && current.getName() !== JAVA_OBJECT; current = current.getSuperclass()) {
    names.push(current.getName());
  }
  return names;
});

// The class and its superclasses, then its interfaces, each before those that it extends, and java.lang.Object at the end.
export const typeNames = cached((type) => {
  const interfaces: string[] = [];
  const add = (javaClass: Java.Wrapper) => {
    for (const parent of javaClass.getInterfaces()) {
      interfaces.push(parent.getName());
      add(parent);
    }
  };
  for (const name of superclassesOf(type)) add(classOf(name));
  return [...superclassesOf(type), ...interfaces.filter((name, i) => interfaces.lastIndexOf(name) === i), JAVA_OBJECT];
});

// android.webkit is implemented in an app of its own, WebView, which has its own class loader.
function isWebViewLoader(loader: Java.Wrapper): boolean {
  const provider = useJavaClass("android.webkit.WebViewFactory").sProviderInstance.value;
  return provider !== null && Java.cast(provider, useJavaClass(JAVA_OBJECT)).getClass().getClassLoader().equals(loader);
}

const isPlatformClass = cached((name) => {
  // Kotlin's standard library is part of the app, but its code is known.
  if (name.startsWith("kotlin.")) return true;
  // A Proxy can have the class loader of Android, but its methods call the app.
  if (classOf(name).getSuperclass()?.getName() === "java.lang.reflect.Proxy") return false;
  const loader = classOf(name).getClassLoader();
  return loader === null || loader.$className === "java.lang.BootClassLoader" || isWebViewLoader(loader);
});

const declaredMethodNames = cached((name) => {
  const model = useJavaClass(name).$l;
  return (model.list() as string[]).filter((key) => !key.startsWith("<") && (model.find(key) as string).startsWith("m:"));
});

const methodNames = cached((name) => new Set(superclassesOf(name).flatMap(declaredMethodNames)));

const hasAppCode = cached((key) => {
  const [type, declaredBy] = key.split(" ");
  const classes = superclassesOf(type);
  const platformClass = classes.findIndex(isPlatformClass);
  if (platformClass < 0 || !typeNames(classes[platformClass]).includes(declaredBy)) return true;
  // The app can also override a method that the one of the platform calls, as iterator() of an AbstractList calls get().
  const inherited = methodNames(classes[platformClass]);
  return classes
    .slice(0, platformClass)
    .flatMap(declaredMethodNames)
    .some((method) => inherited.has(method) || method === "toString");
});

// Whether toString() or a method that `declaredBy` has can run code of the app for an object of this type.
export const runsAppCode = (type: string, declaredBy: string): boolean => hasAppCode(`${type} ${declaredBy}`);

// A lock is of type Object too, but it is no data.
const holdsAnyObject = ({ name, type }: Member<any>) =>
  /^\[*L?(java\.lang\.Object|java\.io\.Serializable|android\.os\.(Parcelable|\w*Bundle));?$/.test(type) && !/lock/i.test(name);

// Whether the class has a toString() of its own, and this runs no code of the app: with a field for any object, e.g.
// `Message.obj` or `Pair.first`, it can call the toString() of an object of the app.
export const hasOwnText = cached(
  (type) => methodNames(type).has("toString") && !runsAppCode(type, JAVA_OBJECT) && !javaFields(type).some(holdsAnyObject),
);
