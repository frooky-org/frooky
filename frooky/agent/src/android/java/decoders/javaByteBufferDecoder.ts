import { bytesDecoder } from "../../../shared/decoders/decoders";
import type { DecoderFactory } from "../../../shared/decoders/decoderTypes";
import { membersDecoder } from "../../../shared/decoders/membersDecoder";

const STATE = { call: ["position", "limit", "capacity", ["isDirect", "direct"], ["isReadOnly", "readOnly"]] } as const;

// The position and the limit say which bytes of the buffer a call uses, and `remaining` has these.
export const byteBuffer: DecoderFactory = (context) => {
  const stateOf = membersDecoder({ ...context, owner: "java.nio.Buffer" }, STATE);
  const remainingOf = bytesDecoder(context)!;
  return (buffer) => {
    const state = stateOf(buffer);
    return typeof state === "string" ? state : { ...(state as object), remaining: remainingOf(buffer) };
  };
};
