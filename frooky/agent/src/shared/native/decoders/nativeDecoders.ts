import { bitmask, constant } from "../../decoders/decoders";
import type { DecoderFactory } from "../../decoders/decoderTypes";
import { listDecoder } from "../../decoders/elementsDecoder";
import type { NativeBitmaskPresetName, NativeConstantsPresetName } from "../../frookySettings";
import { decodeFd } from "./nativeFdDecoder";
import type { NativeDecoderResolver } from "./nativeDecoderResolver";
import type { NativeTypeEntry } from "./nativeDecodingRules";
import { sockaddr } from "./nativeSockaddrDecoder";

// The tables of known functions and structs name the constants of a system call without `bitmask` or `constant`.
const withConstants =
  (decoder: DecoderFactory, name: NativeBitmaskPresetName | NativeConstantsPresetName): DecoderFactory =>
  (context) =>
    decoder({ ...context, options: name });

const fd: DecoderFactory = (context) => {
  const { number } = context.entry;
  const { constants } = (context.resolver as NativeDecoderResolver).types.registry;
  // A `uintptr_t` can be text.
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
  nullTerminatedArray,
  // Only for the tables: a hook file can't name them.
  sockaddr,
  socketDomain: withConstants(constant, "socketDomain"),
  openFlags: withConstants(bitmask, "openFlags"),
  mmapProt: withConstants(bitmask, "mmapProt"),
  mmapFlags: withConstants(bitmask, "mmapFlags"),
  dlopenFlags: withConstants(bitmask, "dlopenFlags"),
  socketType: withConstants(bitmask, "socketType"),
};
