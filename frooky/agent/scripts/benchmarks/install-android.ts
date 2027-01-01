import { resolveClassMembers } from "../../src/android/java/javaBridgeWorkarounds";
import { androidPlatform } from "../../src/android/platform";
import type { InstallCase } from "./installHarness";
import { casesOf, createInstallExports, functionCases } from "./installHarness";
import { ANDROID_FUNCTIONS, JAVA_METHODS } from "./installTargets";

const cases: InstallCase[] = [
  ...functionCases(ANDROID_FUNCTIONS),
  ...casesOf("java", ["method", "classes"], JAVA_METHODS, (javaClass, hooks) => ({ javaClass, hooks })),

  { name: "native: EVP_Digest* of libcrypto.so", hookCollections: [{ module: "libcrypto.so", hooks: ["EVP_Digest*"] }] },
  { name: "native: SSL_write of lib*.so", hookCollections: [{ module: "lib*.so", hooks: ["SSL_write"] }] },
  { name: "java: 1 method in java.security.*", hookCollections: [{ javaClass: "java.security.*", hooks: ["toString"] }] },
];

rpc.exports = createInstallExports(androidPlatform, cases, resolveClassMembers);
