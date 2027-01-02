import type { Param, RetType } from "../../../shared/decoders/framework/decodable";
import type { Hook } from "../../../shared/hook/hook";
import type { SameHookCalls } from "../../../shared/hook/sameHookCalls";
import type { NamePattern } from "../../../shared/namePattern";
import type { ClassInfo } from "../decoders/helpers/objcClassInfo";
import type { ObjcDecodable } from "../decoders/framework/objcDecoderResolver";
import type { ObjcMethodSignature } from "../objcBridgeWorkarounds";

export type ObjcMethodType = "instance" | "class";

// The classes of the hook file that only inherit a hooked method, whose code also runs for other classes.
export class InheritingClasses {
  // By the class of the object, as asking for it is most of the time of a call that isn't recorded.
  private readonly known = new Map<ClassInfo, string | undefined>();

  constructor(
    private readonly names: ReadonlySet<string>,
    // That of the hook file, if it names no single class.
    readonly pattern?: NamePattern,
  ) {}

  // The one that an object of this class belongs to, or undefined.
  nameFor(info: ClassInfo): string | undefined {
    if (this.known.has(info)) return this.known.get(info);
    const inheriting = info.ancestors.find((name) => this.names.has(name));
    const name = inheriting && this.pattern ? info.ancestors.find((name) => this.pattern!.test(name)) : inheriting;
    this.known.set(info, name);
    return name;
  }
}

export interface ObjcHook extends Hook {
  // The class or the protocol of the hook file, or the pattern for a method that several classes of it inherit.
  objcClass: string;
  // The names of the class that has the code, the readable one last.
  implementingNames: readonly string[];
  inheriting?: InheritingClasses;
  selector: string;
  methodType: ObjcMethodType;
  address: NativePointer;
  methodHandle?: NativePointer;
  // The class that has the method itself, its metaclass for a class method.
  classHandle: NativePointer;
  params: (Param & ObjcDecodable)[];
  returns?: RetType & ObjcDecodable;
  // From the method's type encoding; determines register classes and swizzle signature regardless of declared params.
  encodedArgTypes: string[];
  encodedReturnType: string;
  structCallTypes?: ObjcMethodSignature["structCallTypes"];
  structLayouts?: ObjcMethodSignature["structLayouts"];
  sameHookCalls?: SameHookCalls<ObjcHook, NativePointer>;
}

const signOf = ({ methodType }: ObjcHook): "+" | "-" => (methodType === "class" ? "+" : "-");

// As in a hook file, e.g. `-setObject:forKey:`.
export function objcMethodName(hook: ObjcHook): string {
  return `${signOf(hook)}${hook.selector}`;
}

// The class that has the code, if it isn't the one of the hook file.
export const implementingClassOf = ({ implementingNames, objcClass }: ObjcHook): string | undefined =>
  implementingNames.includes(objcClass) ? undefined : implementingNames.at(-1);

// The hooks of a protocol only differ in the class with the code.
export function describeObjcHook(hook: ObjcHook): string {
  const implementingClass = implementingClassOf(hook);
  return `${signOf(hook)}[${hook.objcClass} ${hook.selector}]${implementingClass === undefined ? "" : ` (in ${implementingClass})`}`;
}
