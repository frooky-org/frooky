import type { Member, ValueSettings } from "../../../decoders/framework/decoderTypes";
import type { Cut, ReadSettings, ValueReaders, VisitElement } from "../../../decoders/framework/valueConverter";
import { BaseValueConverter } from "../../../decoders/framework/valueConverter";
import type { CMemory } from "../helpers/cMemory";
import type { NativeReaders } from "./nativeDecodingRules";
import { ruleFor } from "./nativeDecodingRules";

function readersOf(type: string, names: readonly string[], memory: CMemory, settings: ValueSettings): NativeReaders {
  const { decoder: _, ...byRule } = ruleFor(memory, type, settings);
  const { objects } = memory.types.registry;
  return Object.assign({}, byRule, ...names.map((name) => objects?.readersOf?.(name) ?? {}).reverse());
}

// A value is a pointer, also if it is a number, which is then the content of its register. The type only comes from the
// declaration, except for an object of another language.
export class NativeValueConverter extends BaseValueConverter<NativePointer> {
  declare protected readonly readers: NativeReaders;

  // `names` are the type and what it stands for or extends.
  constructor(
    type: string,
    names: readonly string[],
    protected readonly memory: CMemory,
    settings: ValueSettings = {},
  ) {
    super(type, readersOf(type, names, memory, settings));
  }

  fields(): Member<NativePointer>[] {
    return this.memory.fieldsOf(this.type);
  }

  override can(...readers: (keyof NativeReaders)[]): boolean {
    return super.can(...(readers as (keyof ValueReaders<NativePointer>)[]));
  }

  toUtf16Text(pointer: NativePointer, { maxLength, slice }: ReadSettings): Cut<string> {
    return this.readers.utf16!(pointer, maxLength, slice) as Cut<string>;
  }

  // Of a pointer to pointers whose last one is NULL.
  toNullTerminatedList(pointer: NativePointer, { maxItems, slice }: ReadSettings, visit: VisitElement<NativePointer>): boolean {
    return this.readers.listUpToNull!(pointer, maxItems, visit, slice);
  }
}
