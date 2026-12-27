import type { Value } from "../../../shared/decoders/codeDecoder";

// The position and the limit say which bytes of the buffer a call uses, and `remaining` has these.
export function decode(buffer: Value) {
  return {
    position: buffer.call("position"),
    limit: buffer.call("limit"),
    capacity: buffer.call("capacity"),
    direct: buffer.call("isDirect"),
    readOnly: buffer.call("isReadOnly"),
    remaining: buffer.bytes(),
  };
}
