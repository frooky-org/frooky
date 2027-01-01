import { iosPlatform } from "../../src/ios/platform";
import type { InstallCase } from "./installHarness";
import { casesOf, createInstallExports, functionCases } from "./installHarness";
import { IOS_FUNCTIONS, OBJC_METHODS, SWIFT_METHODS } from "./installTargets";

const cases: InstallCase[] = [
  ...functionCases(IOS_FUNCTIONS),
  ...casesOf("objc", ["method", "classes"], OBJC_METHODS, (objcClass, hooks) => ({ objcClass, hooks })),
  ...casesOf("swift", ["method", "types"], SWIFT_METHODS, (type, hooks) => ({ swiftType: `Foundation.${type}`, hooks })),

  { name: "native: CC_SHA* of libcommonCrypto.dylib", hookCollections: [{ module: "libcommonCrypto.dylib", hooks: ["CC_SHA*"] }] },
  { name: "native: 1 function in lib*.dylib", hookCollections: [{ module: "lib*.dylib", hooks: ["CC_SHA256"] }] },
  { name: "objc: 1 method in NSURL*", hookCollections: [{ objcClass: "NSURL*", hooks: ["-description"] }] },
  { name: "swift: 1 method in Foundation.URL*", hookCollections: [{ swiftType: "Foundation.URL*", hooks: ["hash(into:)"] }] },
];

rpc.exports = createInstallExports(iosPlatform, cases);
