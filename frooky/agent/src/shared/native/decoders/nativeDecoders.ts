import type { SystemConstants } from "../../decoders/constantNames";
import { decodeConstant } from "../../decoders/constantNames";
import { bitmaskDecoder } from "../../decoders/decoders";
import type { DecoderContext, DecoderFactory } from "../../decoders/decoderTypes";
import { listDecoder } from "../../decoders/elementsDecoder";
import type { NativeBitmaskPresetName } from "../../frookySettings";
import { decodeFd } from "./nativeFdDecoder";
import type { NativeContent, NativeReader } from "./nativeReader";
import { sockaddr } from "./nativeSockaddrDecoder";

const systemConstants = ({ lookup }: DecoderContext<NativePointer>) => (lookup.reader as NativeReader).types.registry.constants;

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
  const { number } = context.content;
  const { constants } = presets(context).socketDomain;
  return number && ((value) => decodeConstant(number(value) as number, constants));
};

const fd: DecoderFactory = (context) => {
  const { number } = context.content;
  const constants = systemConstants(context);
  // 64-bit integers, e.g. a `uintptr_t`, are text.
  return number && ((value) => decodeFd(Number(number(value)), constants));
};

const utf16: DecoderFactory = ({ content, settings: { maxLength } }) => {
  const { utf16: text } = content as NativeContent;
  return text && ((value, slice) => text(value, maxLength, slice));
};

const nullTerminatedArray: DecoderFactory = (context) => listDecoder(context, {}, (context.content as NativeContent).listUpToNull);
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
