import Java from "frida-java-bridge";
import type { Member } from "../../../shared/decoders/valueReader";
import { cached } from "../../../shared/utils";
import { JAVA_OBJECT } from "../jni";
import { javaFields } from "./javaMembers";
import { classObjectOf, useClassObject, useJavaClass } from "./javaValues";

const superclassesOf = cached((type) => {
  const classes: Java.Wrapper[] = [];
  for (let current = useJavaClass(type); current.$className !== JAVA_OBJECT;) {
    classes.push(current);
    const superclass = classObjectOf(current).getSuperclass();
    if (superclass === null) break;
    current = useClassObject(superclass);
  }
  return classes;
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
  const classes = superclassesOf(type);
  for (const javaClass of classes) add(classObjectOf(javaClass));
  const names = classes.map(({ $className }) => $className);
  return [...names, ...interfaces.filter((name, i) => interfaces.lastIndexOf(name) === i), JAVA_OBJECT];
});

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

function declaredMethodNames({ $l: model }: Java.Wrapper): string[] {
  return (model.list() as string[]).filter((key) => !key.startsWith("<") && (model.find(key) as string).startsWith("m:"));
}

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
