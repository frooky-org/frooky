import type { Member } from "../../../../shared/decoders/framework/decoderTypes";
import { readersIn } from "../../../../shared/decoders/framework/decoderChoice";
import type { ValueReaders } from "../../../../shared/decoders/framework/valueConverter";
import { BaseValueConverter } from "../../../../shared/decoders/framework/valueConverter";
import { cached } from "../../../../shared/utils";
import { toJavaTypeName } from "../../../../shared/input/inputJavaNames";
import { typeNames } from "../helpers/javaAppCode";
import { javaFields, javaMethods } from "../helpers/javaMembers";
import { handleOf } from "../helpers/javaValues";
import { isObject, ruleFor } from "./javaDecodingRules";
import { knownType } from "./javaRegistry";

// By the rule for the type, and what the registry says about it and what it extends.
const readersOf = cached((type): ValueReaders<any> => {
  const names = (isObject(type) ? typeNames(type) : [type]).map(toJavaTypeName);
  const { decoder: _, ...byRule } = ruleFor(type);
  return Object.assign({}, byRule, ...names.map((name) => readersIn(knownType(name))).reverse());
});

const membersOf = (type: string, list: (type: string) => Member<any>[]): Member<any>[] =>
  isObject(type) ? list(type).map((member) => ({ ...member, read: (object) => member.read(handleOf(object)) })) : [];
const fieldsOf = cached((type) => membersOf(type, javaFields));
const methodsOf = cached((type) => membersOf(type, javaMethods));

// An object is a wrapper of Frida or a bare reference, which is faster. Frida gives a primitive and most strings as values of
// TypeScript.
export class JavaValueConverter extends BaseValueConverter<any> {
  constructor(type: string) {
    super(type, readersOf(type));
  }

  fields(): Member<any>[] {
    return fieldsOf(this.type);
  }

  override methods(): Member<any>[] {
    return methodsOf(this.type);
  }
}
