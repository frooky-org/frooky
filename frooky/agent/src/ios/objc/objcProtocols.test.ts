import ObjC from "frida-objc-bridge";
import { declaresProtocol, implementsProtocol, methodNamesOf, protocolNamed } from "./objcProtocols";

const method = { retType: "void", argTypes: [] } as ObjC.ProtocolMethodSpec;
const optional = { ...method, optional: true } as ObjC.ProtocolMethodSpec;
const registerProtocol = (name: string, protocols: ObjC.Protocol[], methods: Record<string, ObjC.ProtocolMethodSpec>): ObjC.Protocol =>
  ObjC.protocols[name] ?? ObjC.registerProtocol({ name, protocols, methods });

const Closable = registerProtocol("FrookyProtocolClosable", [ObjC.protocols.NSObject], { "- close": method });
const Store = registerProtocol("FrookyProtocolStore", [Closable], { "- save": method, "- refresh": optional, "+ shared": method });

const registerClass = (name: string, superclass: ObjC.Object, protocols: ObjC.Protocol[] = []): ObjC.Object =>
  ObjC.classes[name] ?? ObjC.registerClass({ name, super: superclass, protocols });
const Cache = registerClass("FrookyProtocolCache", ObjC.classes.NSObject);
const TokenCache = registerClass("FrookyProtocolTokenCache", Cache, [Store]);
const SecureCache = registerClass("FrookyProtocolSecureCache", TokenCache);

describe("protocolNamed()", () => {
  it("finds a protocol of iOS and one of an app, also by the name that Swift gives it", () => {
    const mangledName = "_TtP13FrookyTestApp5Store_";
    registerProtocol(mangledName, [], { "- save": method });

    const names = ["NSURLSessionTaskDelegate", "FrookyProtocolStore", mangledName, "FrookyTestApp.Store"].map((name) => protocolNamed(name)?.name);

    expect(names).toEqual(["NSURLSessionTaskDelegate", "FrookyProtocolStore", "FrookyTestApp.Store", "FrookyTestApp.Store"]);
  });

  it("finds none for another name, and not the one of nearly every class", () => {
    expect(["FrookyProtocolMissing", "NSUserDefaults", "NSObject", "toString"].map(protocolNamed)).toEqual(Array(4).fill(undefined));
  });
});

describe("declaresProtocol() and implementsProtocol()", () => {
  it("tell the class that declares a protocol from its subclasses, and find a protocol that this one extends", () => {
    const results = [Cache, TokenCache, SecureCache].flatMap(({ handle }) =>
      [Store, Closable].map((protocol) => [declaresProtocol(handle, protocol), implementsProtocol(handle, protocol)]),
    );

    expect(results).toEqual([
      [false, false],
      [false, false],
      [true, true],
      [true, true],
      [false, true],
      [false, true],
    ]);
  });
});

describe("methodNamesOf()", () => {
  it("lists required and optional methods, also of the protocols that this one extends, without those of NSObject", () => {
    expect(methodNamesOf(Store).sort()).toEqual(["+ shared", "- close", "- refresh", "- save"]);
  });
});
