import type { SwiftMethodDetails } from "./swiftMethodSymbols";
import {
  ambiguousTypeOf,
  clearSymbolCaches,
  findDeclaredMethods,
  findMethodBySymbol,
  findProtocolCode,
  findTypeMethods,
  signatureOf,
  typeSymbolFilter,
} from "./swiftMethodSymbols";
import { enumerateTypes } from "frida-swift-bridge/abi";

describe("typeSymbolFilter()", () => {
  it("matches length-prefixed and word-substituted type identifiers", () => {
    const analytics = typeSymbolFilter("MastgSDK.MastgAnalytics");
    const vault = typeSymbolFilter("MastgSDK.MastgTokenVault");
    const app = typeSymbolFilter("MASTestApp.MASTestAppApp");

    expect(analytics("$s8MastgSDK14MastgAnalyticsC5trackyyF")).toBe(true);
    expect(analytics("_$s8MastgSDK0A9AnalyticsC5track5event10propertiesSbSS_SDyS2SGtF")).toBe(true);
    expect(analytics("_$s8MastgSDK0A10TokenVaultO5store5token7accountS2S_SStFZ")).toBe(false);
    expect(vault("_$s8MastgSDK0A10TokenVaultO5store5token7accountS2S_SStFZ")).toBe(true);
    expect(app("_$s10MASTestApp0abB0V5$mainyyFZ")).toBe(true);
  });

  it("splits digit boundaries and rejects non-Swift symbols", () => {
    const client = typeSymbolFilter("WebSDK.Web3Client");

    expect(client("$s6WebSDK0A73ClientC4sendyyF")).toBe(true);
    expect(client("_CC_SHA256")).toBe(false);
    expect(client("-[MastgObjcTest receiveString:]")).toBe(false);
  });

  it("requires the names of the outer types of a nested type", () => {
    const value = typeSymbolFilter("Foundation.URL.Template.Value");

    expect(value("$s10Foundation3URLV8TemplateV5ValueV4textyAGSSFZ")).toBe(true);
    expect(value("$s10Foundation20PredicateExpressionsO5ValueV8evaluateyxAA0B8BindingsVKF")).toBe(false);
  });

  it("only looks for the last part of the name of a private type", () => {
    const hidden = typeSymbolFilter("MyApp.(Hidden in _1234).Token");

    expect(hidden("$s5MyApp6Hidden33_1234LLV5TokenV4loadyyF")).toBe(true);
    expect(hidden("$s5MyApp6Hidden33_1234LLV4loadyyF")).toBe(false);
  });

  it("allows standard-library S-prefixed substitutions only for Swift and _Concurrency types", () => {
    const swiftString = typeSymbolFilter("Swift.String");
    const concurrencyTask = typeSymbolFilter("_Concurrency.Task");
    const appString = typeSymbolFilter("MyApp.String");

    expect(swiftString("_$sSS10lowercasedSSyF")).toBe(true);
    expect(concurrencyTask("$sScT6cancelyyF")).toBe(true);
    expect(appString("_$sSS10lowercasedSSyF")).toBe(false);
  });
});

describe("findTypeMethods()", () => {
  afterEach(clearSymbolCaches);

  it("finds the same methods of a type by the name of a method as without it", () => {
    const app = Process.findModuleByName("MASTestApp.debug.dylib") ?? Process.getModuleByName("MASTestApp");
    const [foundation, cryptoKit] = ["Foundation", "CryptoKit"].map((name) => Process.getModuleByName(name));
    // Overloads, a generic method, one of which only its thunk has a symbol on a device, one of a nested type and a private one.
    const methods: [Module, string, string][] = [
      [foundation, "Foundation.URL", "appendingPathComponent"],
      [cryptoKit, "CryptoKit.HMAC", "authenticationCode"],
      [foundation, "Foundation.JSONEncoder", "encode"],
      [cryptoKit, "CryptoKit.Insecure.MD5", "finalize"],
      [app, "MASTestApp.MastgSafe", "unlock"],
    ];

    for (const [module, type, methodName] of methods) {
      const all = findTypeMethods(module, type).filter((method) => signatureOf(method)?.methodName === methodName);

      expect(all.length).toBeGreaterThan(0);
      expect(findTypeMethods(module, type, methodName)).toEqual(all);
    }
  });

  it("finds the same methods of nested types whichever type was looked up before", () => {
    const foundation = Process.getModuleByName("Foundation");
    const types = ["Foundation.URL.Template", "Foundation.URL", "Foundation.URL.FormatStyle", "Foundation.URLComponents"];
    const methodsOf = (type: string) =>
      findTypeMethods(foundation, type)
        .map(({ name, address }) => `${address} ${name}`)
        .sort();
    const alone = types.map((type) => {
      clearSymbolCaches();
      return methodsOf(type);
    });
    for (const methods of alone) expect(methods.length).toBeGreaterThan(0);

    clearSymbolCaches();
    expect(types.map(methodsOf)).toEqual(alone);
    clearSymbolCaches();
    expect([...types].reverse().map(methodsOf).reverse()).toEqual(alone);
  });

  // Symbols of iOS 27.3 and of the target app, as other versions don't have the same private methods.
  function moduleWith(symbols: [mangledName: string, address: number][]): Module {
    const enumerateSymbols = () => symbols.map(([name, address]) => ({ name, address: ptr(address) }));
    return { path: "/frooky/test", enumerateSymbols, enumerateExports: () => [] } as unknown as Module;
  }

  const GMT_OFFSET =
    "$s10Foundation22_TimeZoneSingleDSTRuleC10_gmtOffset33_E60313086B32CEF89287080DFB63C6D3LL3era4year5month3day0Q6OfWeek7secondsS2i_S5itF";

  it("finds a private method and the methods of a private type, and names them without their file", () => {
    const encoder = "$s10Foundation13__JSONEncoder33_12768CA107A31EF2DCE034FD75B541C9LLC9takeValueAA0bK0OSgyF";
    const isEqual = "$s10MASTestApp10DemoResultV10CodingKeys33_D2ECF2A7891D3BE1C7A0EB54383FC75CLLO21__derived_enum_equalsySbAF_AFtFZ";
    const module = moduleWith([
      [GMT_OFFSET, 0x10],
      [encoder, 0x20],
      [isEqual, 0x30],
    ]);

    const found = ["Foundation._TimeZoneSingleDSTRule", "Foundation.__JSONEncoder", "MASTestApp.DemoResult.CodingKeys"].map((type) =>
      findTypeMethods(module, type).map(({ name, address, mangledName, isStatic }) => [name, address.toInt32(), mangledName, isStatic]),
    );

    const parameters = ["era", "year", "month", "day", "dayOfWeek", "seconds"].map((label) => `${label}: Swift.Int`).join(", ");
    const keys = "MASTestApp.DemoResult.CodingKeys";
    expect(found).toEqual([
      [[`Foundation._TimeZoneSingleDSTRule._gmtOffset(${parameters}) -> Swift.Int`, 0x10, GMT_OFFSET, false]],
      [["Foundation.__JSONEncoder.takeValue() -> Swift.Optional<Foundation.JSONEncoderValue>", 0x20, encoder, false]],
      [[`${keys}.__derived_enum_equals(${keys}, ${keys}) -> Swift.Bool`, 0x30, isEqual, true]],
    ]);
  });

  it("finds the private methods of one name in two files", () => {
    const inOtherFile = GMT_OFFSET.replace("33_E6", "33_F6");
    const module = moduleWith([
      [GMT_OFFSET, 0x10],
      [inOtherFile, 0x20],
    ]);

    expect(findTypeMethods(module, "Foundation._TimeZoneSingleDSTRule").map(({ mangledName }) => mangledName)).toEqual([GMT_OFFSET, inOtherFile]);
  });

  it("takes the `init` and the `__allocating_init` of a class for one method, also if the class or the initializer is private", () => {
    const ofPrivateClass = "$s10MASTestApp19ResourceBundleClass33_9471609302C95FC8EC1D59DD4CF2A2DBLLCADycf";
    const isPrivate = "$s7Combine16PublishedSubjectC7ConduitCyAEyx_qd__GACyxG_qd__tc33_3EE10A1373D69D2E77D61F4C5D1DE33ALlf";
    const inOtherFile = isPrivate.replace("33_3EE1", "33_4EE1");
    const module = moduleWith(
      [ofPrivateClass, isPrivate, inOtherFile].flatMap((symbol, i): [string, number][] => [
        [`${symbol}C`, 0x100 + i],
        [`${symbol}c`, 0x200 + i],
      ]),
    );

    const initializersOf = (type: string) => findTypeMethods(module, type).map(({ name, ...rest }) => [name, rest.address, rest.allocatingAddress]);
    expect(initializersOf("MASTestApp.ResourceBundleClass")).toEqual([
      ["MASTestApp.ResourceBundleClass.init() -> MASTestApp.ResourceBundleClass", ptr(0x200), ptr(0x100)],
    ]);
    const conduit = "Combine.PublishedSubject.Conduit.init(Combine.PublishedSubject<A>, A1) -> Combine.PublishedSubject<A>.Conduit<A1>";
    expect(initializersOf("Combine.PublishedSubject.Conduit")).toEqual([
      [conduit, ptr(0x201), ptr(0x101)],
      [conduit, ptr(0x202), ptr(0x102)],
    ]);
  });

  it("finds the methods of a type in an extension of another module's type, but none of an extension with a `where` clause", () => {
    const invalidate = "$s10Foundation16AttributedStringV7SwiftUIE10UTF16CacheV10invalidateyyF";
    const encode = "$s10Foundation20PredicateExpressionsO5EqualVAASeRzSERzSeR_SER_rlE6encode2toys7Encoder_p_tKF";
    const module = moduleWith([
      [invalidate, 0x10],
      [encode, 0x20],
    ]);

    const [cache] = findTypeMethods(module, "Foundation.AttributedString.UTF16Cache");
    expect(cache?.name).toBe("Foundation.AttributedString.UTF16Cache.invalidate() -> ()");
    expect(findTypeMethods(module, "Foundation.PredicateExpressions.Equal")).toEqual([]);
  });

  it("finds each of the methods that share one address", () => {
    const content = (label: string) => `$s7SwiftUI19_ConditionalContentV${label}ACyxq_GAC7StorageOyxq__G_tcfC`;
    const module = moduleWith([
      [content("9__storage"), 0x10],
      [content("8_storage"), 0x10],
    ]);

    const parametersAndResult = "SwiftUI._ConditionalContent<A, B>.Storage) -> SwiftUI._ConditionalContent<A, B>";
    expect(findTypeMethods(module, "SwiftUI._ConditionalContent").map(({ name, address }) => [name, address.toInt32()])).toEqual([
      [`SwiftUI._ConditionalContent.init(__storage: ${parametersAndResult}`, 0x10],
      [`SwiftUI._ConditionalContent.init(_storage: ${parametersAndResult}`, 0x10],
    ]);
  });
});

describe("signatureOf()", () => {
  it("parses the name of a method once, also of one that can't be parsed", () => {
    const methodOf = (name: string): SwiftMethodDetails => ({ name, address: NULL, mangledName: "" });
    const load = methodOf("MyApp.Api.load(_: Swift.Int, by: Swift.String) -> Swift.Bool");

    expect(signatureOf(load)).toEqual({
      methodName: "load",
      argLabels: ["", "by"],
      argTypeNames: ["Swift.Int", "Swift.String"],
      retTypeName: "Swift.Bool",
    });
    expect(signatureOf(load)).toBe(signatureOf(load));
    expect(signatureOf(methodOf("MyApp.Api.name.getter : Swift.String"))).toBeUndefined();
  });
});

describe("ambiguousTypeOf()", () => {
  afterEach(clearSymbolCaches);

  it("tells a private type whose name another one has too", () => {
    const swiftUI = Process.enumerateModules().find(({ path }) => path.endsWith("/SwiftUI.framework/SwiftUI"))!;
    const names = [...enumerateTypes(swiftUI)].map(({ fullTypeName }) => String(fullTypeName)).filter((name) => /^SwiftUI\.\w+$/.test(name));
    const twice = names.find((name, i) => names.indexOf(name) !== i)!;
    const once = names.find((name) => names.indexOf(name) === names.lastIndexOf(name))!;
    const methodOf = (typeName: string): SwiftMethodDetails => {
      const [, name] = typeName.split(".");
      const mangledName = `$s7SwiftUI${name.length}${name}33_0123456789ABCDEF0123456789ABCDEFLLV4loadyyF`;
      return { name: `${typeName}.load() -> ()`, address: NULL, mangledName };
    };

    expect([methodOf(twice), methodOf(once)].map(ambiguousTypeOf)).toEqual([twice, undefined]);
  });

  it("takes a type of C for one type, although each module that uses it describes it", () => {
    const mangledName = "$sSo17CGAffineTransformV10FoundationE19_bridgeToObjectiveCSo7NSValueCyF";
    expect(ambiguousTypeOf({ name: "", address: NULL, mangledName })).toBeUndefined();
  });
});

describe("findMethodBySymbol()", () => {
  afterEach(clearSymbolCaches);

  it("finds a method that another module exports in an extension of the type", () => {
    const symbol = "$sSS10FoundationE19_bridgeToObjectiveCSo8NSStringCyF";

    const method = findMethodBySymbol(Process.getModuleByName("libswiftCore.dylib"), "Swift.String", symbol);

    expect(method?.name).toBe("Swift.String._bridgeToObjectiveC() -> __C.NSString");
    expect(Process.getModuleByAddress(method!.address).name).toMatch(/Foundation/);
  });

  it("finds a private method in the symbol table of another binary of the app", () => {
    const symbol = "$s10MASTestApp10DemoResultV10CodingKeys33_D2ECF2A7891D3BE1C7A0EB54383FC75CLLO4hash4intoys6HasherVz_tF";

    const method = findMethodBySymbol(Process.getModuleByName("Foundation"), "MASTestApp.DemoResult.CodingKeys", symbol);

    expect(method?.name).toBe("MASTestApp.DemoResult.CodingKeys.hash(into: inout Swift.Hasher) -> ()");
    expect(Process.getModuleByAddress(method!.address).name).toMatch(/^MASTestApp/);
  });

  it("finds no method of another type or of an extension with a `where` clause", () => {
    const foundation = Process.getModuleByName("Foundation");
    const encode = "$s10Foundation20PredicateExpressionsO5EqualVAASeRzSERzSeR_SER_rlE6encode2toys7Encoder_p_tKF";

    expect(findMethodBySymbol(foundation, "Foundation.Data", "$s10Foundation3URLV6stringACSgSSh_tcfC")).toBeUndefined();
    expect(findMethodBySymbol(foundation, "Foundation.PredicateExpressions.Equal", encode)).toBeUndefined();
  });
});

describe("findProtocolCode() and findDeclaredMethods()", () => {
  afterEach(clearSymbolCaches);

  const HASH_FUNCTION = "CryptoKit.HashFunction";
  const cryptoKit = () => Process.getModuleByName("CryptoKit");
  const selectorsOf = (methods: SwiftMethodDetails[]) => methods.map(({ name }) => name.slice(HASH_FUNCTION.length + 1).replace(/ ->.*/, "")).sort();

  it("find the methods that a protocol has code for, without the ones that it only declares", () => {
    const code = ["hash(bufferPointer: Swift.UnsafeRawBufferPointer)", "hash<A where A1: Foundation.DataProtocol>(data: A1)"];

    expect(selectorsOf(findProtocolCode(cryptoKit(), HASH_FUNCTION, "hash"))).toEqual(code);
    expect(selectorsOf(findProtocolCode(cryptoKit(), HASH_FUNCTION))).toEqual([...code, "update<A where A1: Foundation.DataProtocol>(data: A1)"]);
    expect(findProtocolCode(cryptoKit(), HASH_FUNCTION, "finalize")).toEqual([]);
  });

  it("find a method of the standard library without demangling all of its symbols", () => {
    const start = Date.now();

    const code = findProtocolCode(Process.getModuleByName("libswiftCore.dylib"), "Swift.Sequence", "map");

    expect(code.map(({ name }) => name.split("(")[0])).toContain("Swift.Sequence.map<A>");
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it("find what a protocol declares, in an app by the types that implement it", () => {
    const app = Process.findModuleByName("MASTestApp.debug.dylib") ?? Process.getModuleByName("MASTestApp");
    const declared = (module: Module, protocol: string) =>
      findDeclaredMethods(module, protocol, [module]).map(({ methodName, argLabels }) => `${methodName}(${argLabels})`);

    expect(declared(cryptoKit(), HASH_FUNCTION)).toContain("finalize()");
    expect(declared(cryptoKit(), HASH_FUNCTION)).toContain("update(bufferPointer)");
    expect(declared(app, "MASTestApp.MastgShape")).toEqual(["area()"]);
  });
});
