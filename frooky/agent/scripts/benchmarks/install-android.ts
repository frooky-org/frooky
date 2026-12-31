import Java from "frida-java-bridge";
import { JavaClassResolver } from "../../src/android/java/hook/javaClassResolver";
import { enumerateLoadedClassNames, resolveClassMembers } from "../../src/android/java/javaBridgeWorkarounds";
import { androidPlatform } from "../../src/android/platform";
import { compileClassPattern } from "../../src/shared/namePattern";
import type { FindTypes, InstallCase } from "./installHarness";
import { casesOf, createInstallExports, functionCases } from "./installHarness";
import { ANDROID_FUNCTIONS, JAVA_METHODS } from "./installTargets";

function findClasses({ javaClass }: Record<string, unknown>, matchesNothing: boolean): ReturnType<FindTypes> {
  const { classNamesOf } = JavaClassResolver.prototype as unknown as { classNamesOf: (loader: Java.Wrapper) => string[] };
  const names = new Set([...enumerateLoadedClassNames(), ...Java.enumerateClassLoadersSync().flatMap((loader) => classNamesOf(loader))]);
  if (matchesNothing) return names.size;
  const pattern = compileClassPattern(javaClass as string);
  return [...names].filter((name) => pattern.test(name)).map((name) => ({ countMembers: () => Java.use(name).class.getDeclaredMethods().length }));
}

function inJava(count: () => number): number {
  let result = 0;
  Java.vm.perform(() => (result = count()));
  return result;
}

const cases: InstallCase[] = [
  ...functionCases(ANDROID_FUNCTIONS),
  ...casesOf("java", ["method", "classes"], JAVA_METHODS, (javaClass, hooks) => ({ javaClass, hooks })),

  { name: "native: EVP_* of libcrypto.so", hookCollections: [{ module: "libcrypto.so", hooks: ["EVP_*"] }] },
  { name: "native: EVP_Digest* of libcrypto.so", hookCollections: [{ module: "libcrypto.so", hooks: ["EVP_Digest*"] }] },
  { name: "java: * of Intent", hookCollections: [{ javaClass: "android.content.Intent", hooks: ["*"] }] },

  { name: "native: SSL_write of lib*.so", hookCollections: [{ module: "lib*.so", hooks: ["SSL_write"] }] },
  { name: "native: 1 function in lib*.so", hookCollections: [{ module: "lib*.so", hooks: ["JNI_OnLoad"] }] },
  { name: "native: SSL_* in lib*.so", hookCollections: [{ module: "lib*.so", hooks: ["SSL_*"] }] },
  { name: "native: library pattern without a match", hookCollections: [{ module: "libfrookymissing*.so", hooks: ["*"] }], matchesNothing: true },
  { name: "java: 1 method in java.security.*", hookCollections: [{ javaClass: "java.security.*", hooks: ["toString"] }] },
  { name: "java: * in android.security.keystore.*", hookCollections: [{ javaClass: "android.security.keystore.*", hooks: ["*"] }] },
  { name: "java: class pattern without a match", hookCollections: [{ javaClass: "com.example.**", hooks: ["*"] }], matchesNothing: true },
];

function findTypes(collection: Record<string, unknown>, matchesNothing: boolean): ReturnType<FindTypes> {
  let classes: ReturnType<FindTypes> = [];
  Java.vm.perform(() => {
    const found = findClasses(collection, matchesNothing);
    classes = typeof found === "number" ? found : found.map(({ countMembers }) => ({ countMembers: () => inJava(countMembers) }));
  });
  return classes;
}

rpc.exports = createInstallExports(androidPlatform, cases, findTypes, resolveClassMembers);
