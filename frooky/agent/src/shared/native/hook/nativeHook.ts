import type { Hook } from "../../hook/hook";
import type { HookFileTypes } from "../../inputParsing/inputTypes";

export interface NativeHook extends Hook {
  moduleName: string;
  module: Module;
  symbolName?: string;
  offset?: string;
  address: NativePointer;
  types?: HookFileTypes;
}
