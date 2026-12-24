import type { DecoderFactory } from "../../decoders/decoderTypes";
import { listDecoder } from "../../decoders/elementsDecoder";
import { decodeFd } from "./nativeFdDecoder";
import type { NativeDecoderResolver } from "./nativeDecoderResolver";
import type { NativeTypeEntry } from "./nativeDecodingRules";
import { sockaddr } from "./nativeSockaddrDecoder";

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
  // Only for the tables: a hook file can't name it.
  sockaddr,
};
