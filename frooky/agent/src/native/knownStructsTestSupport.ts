import type { DecoderResolver } from "../shared/decoders/decoderResolver";
import { DEFAULT_DECODER_SETTINGS } from "../shared/defaultValues";
import { logger } from "../shared/logger";
import { onAndroid } from "../shared/testSupport";
import { resolveNamedTypes } from "./decoders/nativeTypeResolver";
import type { NativeTypeContext } from "./nativeStructs";
import { isStructDefinition, structLayout } from "./nativeStructs";

const libc = <R extends NativeFunctionReturnType, A extends NativeFunctionArgumentType[] | []>(name: string, ret: R, args: A) =>
  new NativeFunction(Module.getGlobalExportByName(name), ret, args);

// The tests of the structs of a platform's table, with what the C library itself writes into them.
export function describeKnownStructs(title: string, platformResolver: DecoderResolver<NativePointer>, context: NativeTypeContext): void {
  const structs = context.knownStructs ?? {};
  const resolver = resolveNamedTypes(platformResolver, context);
  const decode = (type: string, value: NativePointer): any =>
    resolver.resolveDecoder({ type, settings: DEFAULT_DECODER_SETTINGS }).decode(value).value;

  describe(title, () => {
    it("has the structs of this architecture", () => {
      expect(Object.keys(structs)).toContain("struct stat");
    });

    it("has fields that all have a place and a decoder", () => {
      const warnSpy = spyOn(logger, "warn");
      try {
        for (const [name, definition] of Object.entries(structs)) {
          if (!isStructDefinition(definition)) continue;
          const { size, fields } = structLayout(name, definition, undefined, context);
          expect(Object.keys(decode(`${name} *`, Memory.alloc(size)))).toEqual(fields.map((field) => field.name));
        }
        expect(warnSpy.mock.calls).toEqual([]);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("decodes what uname() and gmtime_r() write", () => {
      const name = Memory.alloc(2048);
      libc("uname", "int", ["pointer"])(name);
      expect(decode("struct utsname *", name).sysname).toBe(onAndroid ? "Linux" : "Darwin");
      expect(decode("struct utsname *", name).machine).toMatch(/\w+/);

      const time = Memory.alloc(8);
      time.writeS64(365 * 86400 + 3661);
      const tm = Memory.alloc(256);
      libc("gmtime_r", "pointer", ["pointer", "pointer"])(time, tm);
      expect(decode("struct tm *", tm)).toMatchObject({ tm_sec: 1, tm_min: 1, tm_hour: 1, tm_mday: 1, tm_mon: 0, tm_year: 71, tm_gmtoff: "0" });
    });

    it("decodes what stat() writes, with the structs in it", () => {
      const buffer = Memory.alloc(512);
      expect(libc("stat", "int", ["pointer", "pointer"])(Memory.allocUtf8String(Process.getTmpDir()), buffer)).toBe(0);
      const stat = decode("struct stat *", buffer);

      expect(stat.st_mode & 0o170000).toBe(0o040000);
      expect(stat.st_nlink > 0 || Number(stat.st_nlink) > 0).toBe(true);
      const modified = stat.st_mtim ?? stat.st_mtimespec;
      expect(Number(modified.tv_sec)).toBeGreaterThan(0);
      expect(Number(modified.tv_nsec)).toBeLessThan(1_000_000_000);
    });

    it("decodes the list getaddrinfo() returns, by a pointer to its pointer", () => {
      const result = Memory.alloc(Process.pointerSize);
      const getaddrinfo = libc("getaddrinfo", "int", ["pointer", "pointer", "pointer", "pointer"]);
      expect(getaddrinfo(Memory.allocUtf8String("127.0.0.1"), Memory.allocUtf8String("443"), NULL, result)).toBe(0);
      try {
        const info = decode("struct addrinfo **", result);
        expect(info.ai_family).toBe("AF_INET");
        expect(info.ai_addr).toBe("127.0.0.1:443");
        expect(info.ai_canonname).toBeNull();
      } finally {
        libc("freeaddrinfo", "void", ["pointer"])(result.readPointer());
      }
    });

    it("decodes a socket address by its family, whatever struct it is declared as", () => {
      const address = Memory.alloc(128);
      libc("inet_pton", "int", ["int", "pointer", "pointer"])(2, Memory.allocUtf8String("10.0.2.16"), address.add(4));
      address.add(onAndroid ? 0 : 1).writeU8(2);
      address.add(2).writeU16(0xbb01);

      for (const type of ["struct sockaddr *", "const struct sockaddr_in *", "struct sockaddr_storage *"]) {
        expect(decode(type, address)).toBe("10.0.2.16:443");
      }
    });
  });
}
