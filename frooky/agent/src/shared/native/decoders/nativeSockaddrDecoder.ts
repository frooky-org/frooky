import { countArg } from "../../decoders/decoderArgs";
import type { DecoderFactory } from "../../decoders/decoderTypes";
import { formatSockaddr, SOCKADDR_SIZE, sockaddrSize } from "./nativeFdDecoder";

// The bytes of an object, e.g. of a CFDataRef, aren't at its address.
export const sockaddr: DecoderFactory = ({ content: { bytes, identity } }) =>
  bytes && !identity
    ? (address, slice) => formatSockaddr(address, Math.min(countArg(slice, "length") ?? sockaddrSize(address), SOCKADDR_SIZE))
    : undefined;
sockaddr.sliceRoles = ["length"];
