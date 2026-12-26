import Java from "frida-java-bridge";
import { classNameToDescriptor, dexSubtypesInLoaders, loadedSubtypesOf, subclassesOverridingBatch } from "./javaSubclasses";

const sortedNames = (candidates: { className: string }[]): string[] => [...new Set(candidates.map((c) => c.className))].sort();

describe("javaSubclasses", () => {
  it("finds loaded subclasses and interface implementors without loading unloaded classes", () => {
    const implementors = sortedNames(loadedSubtypesOf([Java.use("javax.net.ssl.X509TrustManager")]));
    const subclasses = sortedNames(loadedSubtypesOf([Java.use("java.util.AbstractList")]));

    expect(implementors).toContain("com.android.org.conscrypt.TrustManagerImpl");
    expect(implementors).not.toContain("javax.net.ssl.X509TrustManager");
    expect(subclasses).toContain("java.util.ArrayList");
    expect(subclasses).not.toContain("java.util.AbstractList");
  });

  it("scans unloaded DEX class_def_item entries and filters by declared methods", () => {
    const loaders = Java.enumerateClassLoadersSync();
    const seeds = [classNameToDescriptor("android.webkit.WebResourceRequest")];

    const matchingGetUrl = dexSubtypesInLoaders(loaders, seeds, (name) => name === "getUrl");
    const matchingMissing = dexSubtypesInLoaders(loaders, seeds, (name) => name === "methodThatNoClassDeclares");

    expect(sortedNames(matchingGetUrl.matching)).toContain("org.owasp.mastestapp.ApiRequest");
    expect(matchingMissing.matching).toEqual([]);
    expect(matchingMissing.allDescriptors).toContain("Lorg/owasp/mastestapp/ApiRequest;");
  });

  it("lists loaded subclasses that override a concrete method", () => {
    const AbstractMap = Java.use("java.util.AbstractMap");
    const [[overridingGet]] = subclassesOverridingBatch([{ baseClass: AbstractMap, methods: [AbstractMap.get.overload("java.lang.Object")] }]);

    expect(overridingGet).toContain("java.util.HashMap");
  });
});
