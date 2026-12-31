import type { Direction, Param, RetType } from "../decoders/framework/decodable";
import type { SettingsByType } from "../decoders/framework/decoderTypes";
import type { SwiftTypeKind } from "../output/frookyOutput";
import type { DecoderSettings, HookSettings, BaseDecoderSettings } from "../frookySettings";
import type { HookFileTypes } from "../input/inputTypes";

export type { SwiftTypeKind };

export interface JavaHookDeclaration {
  javaClass: string;
  classLoader?: string;
  includeSubclasses?: boolean;
  method: string;
  // Without `params`, all overloads are hooked.
  params?: Param[];
  returns?: DecoderSettings;
  hookSettings: HookSettings;
  decoderSettings: BaseDecoderSettings;
  settingsByType?: SettingsByType;
}

interface NativeHookDeclarationBase {
  module: string;
  params?: Param[];
  returns?: RetType;
  // For the values that the hook doesn't declare, as frooky knows the function.
  types?: HookFileTypes;
  hookSettings: HookSettings;
  decoderSettings: BaseDecoderSettings;
}

export interface NativeSymbolHookDeclaration extends NativeHookDeclarationBase {
  symbol: string;
  offset?: never;
}

export interface NativeOffsetHookDeclaration extends NativeHookDeclarationBase {
  offset: string;
  symbol?: never;
}

export type NativeHookDeclaration = NativeSymbolHookDeclaration | NativeOffsetHookDeclaration;

export interface ObjcHookDeclaration {
  objcClass: string;
  includeSubclasses?: boolean;
  method: string;
  params?: Param[];
  returns?: DecoderSettings;
  types?: HookFileTypes;
  hookSettings: HookSettings;
  decoderSettings: BaseDecoderSettings;
}

// Without `name` or `direction`, the hook takes them from the method's symbol.
export interface SwiftParamDeclaration {
  type: string;
  name?: string;
  direction?: Direction;
  settings: DecoderSettings;
}

export interface SwiftHookDeclaration {
  swiftType: string;
  includeSubclasses?: boolean;
  method: string;
  // Without `params`, all overloads are hooked.
  params?: SwiftParamDeclaration[];
  returns?: DecoderSettings;
  hookSettings: HookSettings;
  decoderSettings: BaseDecoderSettings;
  settingsByType?: SettingsByType;
}
