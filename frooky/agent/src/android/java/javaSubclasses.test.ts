import Java from "frida-java-bridge";
import type { SubtypeQuery } from "./javaSubclasses";
import { bootDexFiles, classNameToDescriptor, dexFilesOf, findSubtypes } from "./javaSubclasses";

const query = (className: string, methodNames: string[], isBoot = true): SubtypeQuery => ({
  types: new Map([[classNameToDescriptor(className), isBoot]]),
  methodNames,
});
const search = (...queries: SubtypeQuery[]): string[][] => {
  const dexFiles = [...bootDexFiles(), ...Java.enumerateClassLoadersSync().flatMap(dexFilesOf)];
  return findSubtypes(queries, dexFiles).map(({ candidates }) => [...new Set(candidates.map(({ className }) => className))].sort());
};

describe("findSubtypes()", () => {
  it("finds the subclasses and implementations in Android and in the app, without the type itself", () => {
    const [implementations, subclasses, ofApp] = search(
      query("javax.net.ssl.X509TrustManager", ["checkServerTrusted"]),
      query("java.util.AbstractList", ["get"]),
      query("android.webkit.WebResourceRequest", ["getUrl"]),
    );

    expect(implementations).toContain("com.android.org.conscrypt.TrustManagerImpl");
    expect(implementations).not.toContain("javax.net.ssl.X509TrustManager");
    expect(subclasses).toContain("java.util.ArrayList");
    expect(subclasses).not.toContain("java.util.AbstractList");
    expect(ofApp).toContain("org.owasp.mastestapp.ApiRequest");
  });

  it("finds classes that aren't loaded yet, and doesn't load them", () => {
    // Android loads it with the first SharedPreferences of the app.
    expect(search(query("android.content.SharedPreferences", ["getString"]))[0]).toContain("android.app.SharedPreferencesImpl");
  });

  it("only gives the classes with code for one of the methods, but knows all others too", () => {
    const type = "android.webkit.WebResourceRequest";
    const dexFiles = Java.enumerateClassLoadersSync().flatMap(dexFilesOf);

    const [getUrl, pattern, missing] = findSubtypes(
      [query(type, ["getUrl"]), query(type, ["get*Url", "*Main*"]), query(type, ["methodThatNoClassHas"])],
      dexFiles,
    );

    const names = (found: typeof getUrl) => found.candidates.map(({ className }) => className);
    expect(names(getUrl)).toContain("org.owasp.mastestapp.ApiRequest");
    expect(names(pattern)).toContain("org.owasp.mastestapp.ApiRequest");
    expect(names(missing)).toEqual([]);
    expect([...missing.types.keys()]).toContain("Lorg/owasp/mastestapp/ApiRequest;");
  });

  it("finds a class that inherits the code for an interface from a class that isn't one", () => {
    // SpannableStringInternal, which has the methods, doesn't implement GetChars.
    expect(search(query("android.text.GetChars", ["getChars"]))[0]).toContain("android.text.SpannableString");
  });

  it("answers more queries than fit into one search", () => {
    const queries = Array.from({ length: 40 }, (_, i) => query(i % 2 === 0 ? "java.util.AbstractList" : "javax.net.ssl.X509TrustManager", ["*"]));

    const results = search(...queries);

    expect(results).toHaveLength(40);
    for (const [i, result] of results.entries()) expect(result).toEqual(results[i % 2]);
    expect(results[0]).toContain("java.util.ArrayList");
    expect(results[1]).toContain("com.android.org.conscrypt.TrustManagerImpl");
  });
});
