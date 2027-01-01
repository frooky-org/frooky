import Java from "frida-java-bridge";
import { getApi } from "frida-java-bridge/lib/android.js";
import { logger } from "../../shared/logger";
import type { DexFile, SubtypeQuery } from "./javaSubclasses";
import {
  bootDexFiles,
  classNameToDescriptor,
  dexFilesOf,
  findSubtypes,
  loadedBootDexFiles,
  offsetsOfBootClasses,
  openBootDexFiles,
  openDexFiles,
  unloadedBootFiles,
} from "./javaSubclasses";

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

const SUBCLASSES_OF_LISTS = query("java.util.AbstractList", ["get"]);

function classesIn(dexFiles: readonly DexFile[]): string[] {
  const [{ candidates }] = findSubtypes([SUBCLASSES_OF_LISTS], dexFiles);
  return [...new Set(candidates.map(({ className }) => className))].sort();
}

function warningsOf(run: () => void): string[] {
  const warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
  try {
    run();
    return warnSpy.mock.calls.map(([message]) => String(message));
  } finally {
    warnSpy.mockRestore();
  }
}

describe("the DEX files of Android", () => {
  const openAll = (addresses: readonly NativePointer[]) => openDexFiles(addresses, null, true, "Android");

  it("have the same subclasses, whether ART lists them or frooky opens them again", () => {
    const loaded = classesIn(openAll(loadedBootDexFiles()!));

    expect(loaded).toContain("java.util.ArrayList");
    expect(classesIn(openAll(openBootDexFiles()))).toEqual(loaded);
  });

  it("are all searched, also one of which no class is loaded", () => {
    const sizesOf = (dexFiles: readonly DexFile[]) => [...new Set(dexFiles.map(({ header }) => header.add(0x20).readU32()))].sort((a, b) => a - b);

    expect(sizesOf(bootDexFiles())).toEqual(sizesOf(openAll(openBootDexFiles())));
    // In apache-xml.jar, of which an app loads no class while it starts.
    expect(search(query("javax.xml.transform.TransformerFactory", ["newTransformer"]))[0]).toContain(
      "org.apache.xalan.processor.TransformerFactoryImpl",
    );
  });

  it("are checked only in the first search", () => {
    const first = bootDexFiles();
    const second = bootDexFiles();

    expect(first.length).toBeGreaterThan(40);
    expect(first.filter((dexFile) => !second.includes(dexFile))).toEqual([]);
  });

  it("are missing from ART if it has loaded none of their classes", () => {
    const loaded = loadedBootDexFiles()!;
    const files = unloadedBootFiles(loaded);

    const withoutFirst = unloadedBootFiles(loaded.slice(1));

    expect(withoutFirst).toHaveLength(files.length + 1);
    expect(files.filter((file) => !withoutFirst.includes(file))).toEqual([]);
  });

  it("aren't read from ART if it keeps its classes in another way, which would end the app or miss some", () => {
    const offsets = offsetsOfBootClasses();
    const wrong = (["loader", "dexCache", "dexFile"] as const).flatMap((field) =>
      [-8, -4, 4, 8, 40].map((by) => ({ field, by, files: loadedBootDexFiles({ ...offsets, [field]: offsets[field] + by }) })),
    );

    // At some places, a class of Android has a 0 as well, like the one for its class loader.
    const accepted = wrong.filter(({ files }) => files !== undefined);
    expect(accepted.filter(({ field }) => field !== "loader")).toEqual([]);
    const known = loadedBootDexFiles()!.map(String);
    for (const { files } of accepted) expect(known.filter((file) => !files!.map(String).includes(file))).toEqual([]);
  });

  it("are opened again if ART has no function that lists its classes, with a warning", () => {
    const api = getApi() as Record<string, unknown>;
    const name = "art::ClassLinker::VisitClasses";
    const visitClasses = api[name];
    const expected = classesIn(bootDexFiles());
    let found: string[] = [];

    const warnings = warningsOf(() => {
      api[name] = undefined;
      try {
        found = classesIn(bootDexFiles());
      } finally {
        api[name] = visitClasses;
      }
    });

    expect(found).toEqual(expected);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("takes longer");
  });
});

describe("a damaged DEX file", () => {
  // An art::DexFile with a copy of a real file.
  function copyOfDexFile(): { address: NativePointer; header: NativePointer } {
    const original = bootDexFiles().find((dexFile) => dexFile.tables.equals(dexFile.header) && classesIn([dexFile]).length > 0)!;
    const size = original.header.add(0x20).readU32();
    const header = Memory.alloc(size);
    Memory.copy(header, original.header, size);
    const address = Memory.alloc(4 * Process.pointerSize);
    address.add(Process.pointerSize).writePointer(header);
    return { address, header };
  }
  const CLASS_COUNT = 0x60;
  const MAGIC = 0;
  const TABLES = [0x3c, 0x44, 0x64];

  it("is left out with a warning if its header or its tables can't be read", () => {
    const { address, header } = copyOfDexFile();
    const openWith = (offset: number, value: number, owner: string): string[] => {
      const original = header.add(offset).readU32();
      header.add(offset).writeU32(value);
      try {
        return warningsOf(() => expect(openDexFiles([address], null, true, owner)).toEqual([]));
      } finally {
        header.add(offset).writeU32(original);
      }
    };

    expect(openDexFiles([address], null, true, "a copy")).toHaveLength(1);
    expect(openWith(MAGIC, 0, "no magic").join()).toContain("1 of 1 DEX files of no magic");
    for (const table of TABLES) expect(openWith(table, 0x7ffffff0, `table ${table}`)).toHaveLength(1);
  });

  it("is reported for each class loader, also if both have a class of the same name", () => {
    const warnings = warningsOf(() => {
      for (const { address, header } of [copyOfDexFile(), copyOfDexFile()]) {
        header.add(MAGIC).writeU32(0);
        openDexFiles([address], null, false, "a class loader");
        openDexFiles([address], null, false, "a class loader");
      }
    });

    expect(warnings).toHaveLength(2);
  });

  it("is searched with a warning if frooky doesn't know its version", () => {
    const { address, header } = copyOfDexFile();
    header.add(4).writeUtf8String("042");

    const warnings = warningsOf(() => expect(classesIn(openDexFiles([address], null, true, "a copy"))).not.toEqual([]));

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("version 042");
  });

  it("is left out of the search with one warning if it can't be read, and the others are searched", () => {
    const { address, header } = copyOfDexFile();
    const [damaged] = openDexFiles([address], null, true, "a copy");
    const others = bootDexFiles();
    const expected = classesIn(others);
    expect(classesIn([damaged])).not.toEqual([]);

    header.add(CLASS_COUNT).writeU32(20_000_000);

    let found: string[][] = [];
    const warnings = warningsOf(() => (found = [classesIn([damaged, ...others]), classesIn([...others, damaged])]));
    expect(found).toEqual([expected, expected]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Couldn't search a DEX file of Android: Error: access violation");
  });

  it("is left out of the search if the app has closed it", () => {
    const apk: string = Java.use("android.app.ActivityThread").currentApplication().getPackageCodePath();
    const PathClassLoader = Java.use("dalvik.system.PathClassLoader");
    const loader = PathClassLoader.$new.overload("java.lang.String", "java.lang.ClassLoader").call(PathClassLoader, apk, null);
    const closed = dexFilesOf(loader);
    const others = bootDexFiles();
    const expected = classesIn(others);
    for (const element of Java.cast(loader, Java.use("dalvik.system.BaseDexClassLoader")).pathList.value.dexElements.value)
      element.dexFile.value?.close();

    let found: string[] = [];
    const warnings = warningsOf(() => (found = classesIn([...closed, ...others])));

    expect(closed.length).toBeGreaterThan(0);
    expect(found).toEqual(expected);
    expect(warnings.every((warning) => warning.includes("DEX file of class loader dalvik.system.PathClassLoader"))).toBe(true);
    expect(warnings).toHaveLength(closed.length);
  });
});
