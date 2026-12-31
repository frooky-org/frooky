import Java from "frida-java-bridge";
import { MAX_DEPTH_MARKER } from "../../../shared/decoders/framework/expansionLimit";
import { DEFAULT_BASE_DECODER_SETTINGS } from "../../../shared/defaultValues";
import type { DecoderSettings } from "../../../shared/frookySettings";
import { JavaDecoderResolver } from "./framework/javaDecoderResolver";

function valueOf(type: string, value: unknown, settings: Partial<DecoderSettings> = {}): any {
  const decoder = new JavaDecoderResolver({ type, settings: { ...DEFAULT_BASE_DECODER_SETTINGS, ...settings } }).resolveDecoder();
  return decoder.decode(value).value;
}

const javaBytes = (...bytes: number[]) => Java.array("byte", bytes) as unknown as Java.Wrapper;

const ByteBuffer = Java.use("java.nio.ByteBuffer");

describe("decoding a ByteBuffer", () => {
  it("shows its state and the bytes between the position and the limit, and doesn't move the position", () => {
    const buffer = ByteBuffer.wrap(javaBytes(1, 2, 3, 4, 5, 6, 7, 8));
    const base = Java.cast(buffer, Java.use("java.nio.Buffer"));
    base.position(2);
    base.limit(6);

    expect(valueOf("java.nio.ByteBuffer", buffer).value).toEqual({
      position: 2,
      limit: 6,
      capacity: 8,
      direct: false,
      readOnly: false,
      remaining: "0x03040506",
    });
    expect(base.position()).toBe(2);
    expect(valueOf("java.nio.ByteBuffer", buffer, { maxLength: 2 }).value.remaining).toBe("0x0304...");
    expect(valueOf("java.nio.ByteBuffer", buffer, { maxDepth: 0 }).value).toBe(MAX_DEPTH_MARKER);
  });

  it("shows a direct, a read-only and an empty buffer", () => {
    const direct = ByteBuffer.allocateDirect(2);
    direct.put(0, 0x7f);

    expect(valueOf("java.nio.ByteBuffer", direct.asReadOnlyBuffer()).value).toMatchObject({ direct: true, readOnly: true, remaining: "0x7f00" });
    expect(valueOf("java.nio.ByteBuffer", ByteBuffer.allocate(0)).value.remaining).toBe("");
  });

  it("gives its bytes to a decoder for bytes", () => {
    const buffer = ByteBuffer.wrap(javaBytes(0x68, 0x69));

    expect(valueOf("java.nio.ByteBuffer", buffer).value.remaining).toBe("hi");
    expect(valueOf("java.nio.ByteBuffer", buffer, { byteFormat: "hex" }).value.remaining).toBe("0x6869");
    expect(valueOf("java.nio.ByteBuffer", buffer, { decoder: "hex" })).toBe("0x6869");
    expect(valueOf("java.nio.ByteBuffer", buffer, { decoder: "string" })).toBe("hi");
    expect(valueOf("java.nio.ByteBuffer", buffer, { decoder: "string", maxLength: 1 })).toBe("h...");
    buffer.get();
    expect(valueOf("java.nio.ByteBuffer", buffer, { decoder: "string" })).toBe("i");
    expect(valueOf("java.nio.ByteBuffer", buffer).value.position).toBe(1);
  });
});
