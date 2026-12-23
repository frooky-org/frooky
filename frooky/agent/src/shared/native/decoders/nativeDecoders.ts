import type { SystemConstants } from "../../decoders/constantNames";
import { decodeConstant } from "../../decoders/constantNames";
import { bitmaskDecoder } from "../../decoders/decoders";
import type { DecoderContext, DecoderFactory } from "../../decoders/decoderTypes";
import { listDecoder } from "../../decoders/elementsDecoder";
import type { NativeBitmaskPresetName } from "../../frookySettings";
import { decodeFd } from "./nativeFdDecoder";
import type { NativeDecoderResolver } from "./nativeDecoderResolver";
import type { NativeTypeEntry } from "./nativeDecodingRules";
import { sockaddr } from "./nativeSockaddrDecoder";

const systemConstants = ({ resolver }: DecoderContext<NativePointer>) => (resolver as NativeDecoderResolver).types.registry.constants;

function presets(context: DecoderContext<NativePointer>): SystemConstants["presets"] {
  const constants = systemConstants(context);
  if (constants) return constants.presets;
  throw new Error(`it has values for Android and iOS on arm64 and x86_64, but this process is ${Process.platform} ${Process.arch}`);
}

const flags =
  (name: NativeBitmaskPresetName): DecoderFactory =>
  (context) =>
    bitmaskDecoder(context, presets(context)[name]);

const socketDomain: DecoderFactory = (context) => {
  const { number } = context.entry;
  const { constants } = presets(context).socketDomain;
  return number && ((value) => decodeConstant(number(value) as number, constants));
};

const fd: DecoderFactory = (context) => {
  const { number } = context.entry;
  const constants = systemConstants(context);
  // 64-bit integers, e.g. a `uintptr_t`, are text.
  return number && ((value) => decodeFd(Number(number(value)), constants));
};

const utf16: DecoderFactory = ({ entry, settings: { maxLength } }) => {
  const { utf16: text } = entry as NativeTypeEntry;
  return text && ((value, slice) => text(value, maxLength, slice));
};

const nullTerminatedArray: DecoderFactory = (context) => listDecoder(context, {}, (context.entry as NativeTypeEntry).listUpToNull);
nullTerminatedArray.sliceRoles = ["offset"];

export const NATIVE_DECODERS: Readonly<Record<string, DecoderFactory>> = {
  utf16,
  fd,
  sockaddr,
  nullTerminatedArray,
  socketDomain,
  openFlags: flags("openFlags"),
  mmapProt: flags("mmapProt"),
  mmapFlags: flags("mmapFlags"),
  dlopenFlags: flags("dlopenFlags"),
  socketType: flags("socketType"),
};
