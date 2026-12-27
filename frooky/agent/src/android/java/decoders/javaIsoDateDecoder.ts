import type Java from "frida-java-bridge";
import { isoTimeOf } from "./helpers/javaValues";
import { JavaDecoder } from "./javaDecoder";

// A `long` with the milliseconds since 1970.
export class IsoDateDecoder extends JavaDecoder {
  decode(milliseconds: Java.Wrapper): unknown {
    return isoTimeOf(this.converter.toNumber(milliseconds) as number | string);
  }
}
