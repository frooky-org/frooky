import Swift from "frida-swift-bridge";
import {
  conformsToProtocol,
  ContextDescriptor,
  metadataOf,
  ProtocolRequirementKind,
  readProtocolRequirements,
  WitnessTable,
} from "frida-swift-bridge/abi";
import { findTypeMethods, signatureOf } from "./swiftMethodSymbols";
import type { Implementation, TypeEntry } from "./swiftRuntimeTypes";
import { findSwiftTypes, protocolsOf } from "./swiftRuntimeTypes";
import { SwiftWitnesses, witnessOf } from "./swiftWitnesses";

function implementationOf(typeName: string, protocolName: string): Implementation & { type: TypeEntry } {
  const type = findSwiftTypes(typeName).get(typeName)!;
  return { type, ...protocolsOf(type).find(({ protocol }) => protocol.qualifiedName === protocolName)! };
}

describe("witnessOf()", () => {
  // A framework stores them in another way for a protocol of another one.
  for (const [typeName, protocolName] of [
    ["CryptoKit.SHA256", "CryptoKit.HashFunction"],
    ["Foundation.Date", "Swift.Encodable"],
  ]) {
    it(`finds the functions of ${typeName} for ${protocolName} like the runtime`, () => {
      const { protocol, conformance } = implementationOf(typeName, protocolName);
      const descriptor = new ContextDescriptor(protocol.descriptor);
      const type = metadataOf(Swift.type(typeName)!);
      const table = new WitnessTable(conformsToProtocol(type, descriptor)!, type);

      const methods = readProtocolRequirements(descriptor).filter(({ kind }) => kind === ProtocolRequirementKind.Method);

      expect(methods.length).toBeGreaterThan(0);
      for (const method of methods) expect(String(witnessOf(conformance!, method))).toBe(String(table.requirement(method.witnessIndex)));
    });
  }

  it("finds those of a type of the app, also of a generic one", () => {
    for (const name of ["MastgTokenFile", "MastgTokenList"]) {
      const { protocol, conformance } = implementationOf(`MASTestApp.${name}`, "MASTestApp.MastgTokenStore");
      const [save] = readProtocolRequirements(new ContextDescriptor(protocol.descriptor));

      const { name: symbol } = DebugSymbol.fromAddress(witnessOf(conformance!, save)!);

      expect(symbol).toMatch(new RegExp(`^protocol witness for MastgTokenStore\\.save\\(_:\\) in conformance ${name}`));
    }
  });
});

describe("SwiftWitnesses", () => {
  it("finds the function that has a copy of the method, but none that only calls it", () => {
    const { type, ...implementation } = implementationOf("CryptoKit.SHA256", "CryptoKit.HashFunction");
    const witnesses = new SwiftWitnesses();
    const found = (methodName: string) =>
      findTypeMethods(type.module, type.qualifiedName, methodName)
        .flatMap((method) => witnesses.withoutCallOf({ method, signature: signatureOf(method)! }, type, [implementation]))
        .map(({ method, protocol }) => [method.name, protocol.qualifiedName]);

    expect(found("finalize")).toEqual([["CryptoKit.HashFunction.finalize() -> A.Digest", "CryptoKit.HashFunction"]]);
    expect(found("update")).toEqual([]);
  });
});
