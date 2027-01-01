import type { Hook } from "../shared/hook/hook";
import { missedCalls, unrecordableHooks } from "./appImports";
import { cModuleUnavailableReason } from "../shared/gum/cModule";

const canCompileCModule = cModuleUnavailableReason() === undefined;
const hookOf = (module: string, name: string) => ({ name, address: Process.getModuleByName(module).getExportByName(name) }) as unknown as Hook;

describe("unrecordableHooks()", () => {
  it("names the functions of iOS that the app doesn't call itself, only without a jailbreak", () => {
    Module.load("/usr/lib/libsqlite3.dylib");
    // The iOS target app calls CC_SHA256() and no function of SQLite.
    const hooks = [
      hookOf("libcommonCrypto.dylib", "CC_SHA256"),
      hookOf("libsqlite3.dylib", "sqlite3_step"),
      { name: "app code", address: Process.mainModule.base } as unknown as Hook,
      { name: "objc", address: Process.getModuleByName("Foundation").base, objcClass: "NSString" } as unknown as Hook,
    ];

    const names = unrecordableHooks(hooks).map((hook) => (hook as unknown as { name: string }).name);

    expect(names).toEqual(canCompileCModule ? [] : ["sqlite3_step"]);
  });
});

describe("missedCalls()", () => {
  const swiftHookOf = (symbol: string) =>
    ({ mangledSymbol: symbol, address: Process.getModuleByName("Foundation").getExportByName(symbol) }) as unknown as Hook;

  it("says that a class of the app calls a method with `super`, only without a jailbreak", () => {
    // MastgApiDecoder does this with decode(_:from:), and the app only calls init() and init(string:).
    const symbols = [
      "$s10Foundation11JSONDecoderC6decode_4fromxxm_AA4DataVtKSeRzlFTj",
      "$s10Foundation11JSONDecoderCACycfc",
      "$s10Foundation3URLV6stringACSgSSh_tcfC",
    ];

    const reasons = symbols.map((symbol) => missedCalls(swiftHookOf(symbol)));

    expect(reasons.map((reason) => reason?.includes("`super`"))).toEqual([canCompileCModule ? undefined : true, undefined, undefined]);
  });

  it("says nothing about a function that the app only calls through its imports, and about its own", () => {
    const own = { address: Process.mainModule.base } as unknown as Hook;

    expect([hookOf("libcommonCrypto.dylib", "CC_SHA256"), own].map(missedCalls)).toEqual([undefined, undefined]);
  });
});
