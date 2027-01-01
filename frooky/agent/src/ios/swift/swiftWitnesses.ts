import type { ProtocolConformance, ProtocolRequirement } from "frida-swift-bridge/abi";
import {
  AsyncFunctionPointer,
  ContextDescriptor,
  readProtocolRequirements,
  RelativeDirectPointer,
  RelativeIndirectablePointer,
} from "frida-swift-bridge/abi";
import { moduleRegistry } from "../../shared/gum/moduleRegistry";
import { mentionsGenericSwiftParam, typeParamCountOf } from "./swiftGenerics";
import type { SwiftMethodSignature } from "./swiftMethodDeclaration";
import type { SwiftMethodDetails } from "./swiftMethodSymbols";
import { findRequirements, hasNamedWitnesses, signatureOf } from "./swiftMethodSymbols";
import { isInApp } from "../appBundle";
import type { Implementation, TypeEntry } from "./swiftRuntimeTypes";

type Method = { method: SwiftMethodDetails; signature: SwiftMethodSignature };

// `method` is the function that Swift calls for a method of a type through `protocol`, with the signature that the protocol declares.
export type Witness = Method & { protocol: TypeEntry };

type Requirement = Method & { requirement: ProtocolRequirement };

// Most witnesses only call the method. The optimizer can copy the code of the method into one, e.g. that of SHA256.finalize(), and a hook
// on the method doesn't see the calls through the protocol then.
export class SwiftWitnesses {
  private readonly requirements = new Map<string, Requirement[]>();

  // Without those that call the method. One in another module than the method always does.
  withoutCallOf(own: Method, type: TypeEntry, implementations: readonly Implementation[]): Witness[] {
    const module = moduleRegistry.findByAddress(own.method.address);
    return implementations.flatMap(({ protocol, conformance }) => {
      if (!conformance || moduleRegistry.findByAddress(conformance.handle.strip())?.path !== module?.path) return [];
      const declaring = this.requirementsOf(protocol).filter((each) => !each.requirement.isAsync && isSameMethod(each, own));
      return declaring.flatMap(({ requirement, method, signature }) => {
        const address = witnessOf(conformance, requirement);
        return !address || callsMethod(address, own.method.address, type) ? [] : { method: { ...method, address }, signature, protocol };
      });
    });
  }

  // Those of an implementation that isStrippedInApp(): what they are for is only known from the protocol.
  withoutName({ protocol, conformance }: Implementation, own: readonly Method[], isWanted: (method: SwiftMethodDetails) => boolean): Witness[] {
    if (!conformance) return [];
    return this.requirementsOf(protocol).flatMap((declared) => {
      const { requirement, method, signature } = declared;
      if (!isWanted(method) || own.some((each) => isSameMethod(declared, each))) return [];
      const witness = witnessOf(conformance, requirement);
      const address = witness && requirement.isAsync ? new AsyncFunctionPointer(witness).code : witness;
      return address ? [{ method: { ...method, address }, signature, protocol }] : [];
    });
  }

  // Only those of a framework have names. The type of `self` is behind the type parameters of a generic one.
  private requirementsOf(protocol: TypeEntry): Requirement[] {
    const key = protocol.descriptor.toString();
    let found = this.requirements.get(key);
    if (!found) {
      const methods = findRequirements(protocol.module, protocol.qualifiedName);
      const requirements = methods.length > 0 ? readProtocolRequirements(new ContextDescriptor(protocol.descriptor)) : [];
      found = methods.flatMap((method) => {
        const signature = signatureOf(method);
        const requirement = requirements.find(({ address }) => address.strip().equals(method.address));
        return signature && requirement && typeParamCountOf(method.name) === 0 ? { method, signature, requirement } : [];
      });
      this.requirements.set(key, found);
    }
    return found;
  }
}

// Whether the binary has no names for its witnesses, and so often none for the methods either.
export function isStrippedInApp({ handle }: ProtocolConformance): boolean {
  const module = moduleRegistry.findByAddress(handle.strip());
  return module !== null && isInApp(module.base) && !hasNamedWitnesses(module);
}

function isSameMethod(declared: Method, own: Method): boolean {
  const { methodName, argLabels, argTypeNames } = declared.signature;
  return (
    methodName === own.signature.methodName &&
    argLabels.join() === own.signature.argLabels.join() &&
    argTypeNames.every((type, i) => type === own.signature.argTypeNames[i] || mentionsGenericSwiftParam(type)) &&
    declared.method.isStatic === own.method.isStatic
  );
}

const TABLE_OFFSET = 0x8;
const TRAILING_OBJECTS_OFFSET = 0x10;
const HAS_RESILIENT_WITNESSES = 1 << 16;
const PACK_SHAPE_COUNT_SHIFT = 24;
const CONTEXT_SIZE = 4;
const GENERIC_REQUIREMENT_SIZE = 12;
const PACK_SHAPE_SIZE = 8;
const COUNT_SIZE = 4;
const RESILIENT_WITNESS_SIZE = 8;

// Read from the binary, as asking the runtime for a type with a field of a newer iOS ends the app. A framework that isn't rebuilt with the
// protocol lists its functions next to the requirements that they are for, as the protocol can get more of them.
export function witnessOf(conformance: ProtocolConformance, { address, witnessIndex }: ProtocolRequirement): NativePointer | undefined {
  const { handle, flags, isRetroactive, numConditionalRequirements } = conformance;
  if ((flags & HAS_RESILIENT_WITNESSES) === 0) {
    const table = RelativeDirectPointer.resolve(handle.add(TABLE_OFFSET));
    return table
      ?.add(witnessIndex * Process.pointerSize)
      .readPointer()
      .strip();
  }
  const list = handle.add(
    TRAILING_OBJECTS_OFFSET +
      (isRetroactive ? CONTEXT_SIZE : 0) +
      numConditionalRequirements * GENERIC_REQUIREMENT_SIZE +
      (flags >>> PACK_SHAPE_COUNT_SHIFT) * PACK_SHAPE_SIZE,
  );
  const count = list.readU32();
  for (let i = 0; i < count; i++) {
    const witness = list.add(COUNT_SIZE + i * RESILIENT_WITNESS_SIZE);
    if (RelativeIndirectablePointer.resolve(witness)?.strip().equals(address)) return RelativeDirectPointer.resolve(witness.add(4))?.strip();
  }
  return undefined;
}

const MAX_INSTRUCTIONS = 48;

// A class calls it through its table, as a subclass can override it.
function callsMethod(witness: NativePointer, method: NativePointer, { kind }: TypeEntry): boolean {
  const code = withoutJumps(method);
  let address = withoutJumps(witness);
  if (address.equals(code)) return true;
  for (let i = 0; i < MAX_INSTRUCTIONS; i++) {
    const instruction = Instruction.parse(address);
    if (kind === "class" && /^blr|^br/.test(instruction.mnemonic)) return true;
    const target = targetOf(instruction);
    if (target && withoutJumps(target).equals(code)) return true;
    if (/^(b|ret)$/.test(instruction.mnemonic)) return false;
    address = instruction.next;
  }
  return false;
}

const targetOf = ({ mnemonic, opStr }: Instruction): NativePointer | undefined => (/^bl?$/.test(mnemonic) ? ptr(opStr.replace("#", "")) : undefined);

// Frida doesn't hook a function that only jumps to another one, but that one.
function withoutJumps(address: NativePointer): NativePointer {
  const instruction = Instruction.parse(address);
  return instruction.mnemonic === "b" ? withoutJumps(targetOf(instruction)!) : address;
}
