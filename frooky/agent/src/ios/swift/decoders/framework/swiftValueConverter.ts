import type { Member, TypeRule } from "../../../../shared/decoders/framework/decoderTypes";
import { BaseValueConverter } from "../../../../shared/decoders/framework/valueConverter";
import type { SwiftHookValue } from "../helpers/swiftValues";

// The members of a type, which SwiftDecoderResolver finds, as some are those of an Objective-C object.
export interface SwiftMembers {
  fields: () => Member<unknown>[];
  methods: () => Member<unknown>[];
  methodNamed: (name: string) => Member<unknown> | undefined;
}

// A value of Swift: a value of TypeScript, a class of swiftMemoryReaders.ts or an object of the bridge. The objects of
// Objective-C are read as in its own hooks.
export class SwiftValueConverter extends BaseValueConverter<SwiftHookValue> {
  constructor(
    type: string,
    { decoder: _, ...readers }: TypeRule<unknown>,
    private readonly members: SwiftMembers,
  ) {
    super(type, readers);
  }

  fields(): Member<unknown>[] {
    return this.members.fields();
  }

  override methods(): Member<unknown>[] {
    return this.members.methods();
  }

  override methodNamed(name: string): Member<unknown> | undefined {
    return this.members.methodNamed(name);
  }
}
