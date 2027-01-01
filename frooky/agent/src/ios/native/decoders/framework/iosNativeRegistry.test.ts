import { decodeBitmask } from "../../../../shared/decoders/framework/constantNames";
import type { DecoderSettings, NativeBitmaskPresetName } from "../../../../shared/frookySettings";
import { DEFAULT_BASE_DECODER_SETTINGS } from "../../../../shared/defaultValues";
import { logger } from "../../../../shared/logger";
import { NativeDecoderResolver } from "../../../../shared/native/decoders/framework/nativeDecoderResolver";
import { knownDeclaration } from "../../../../shared/native/knownFunctions";
import { StructLayouts } from "../../../../shared/native/nativeStructs";
import { CTypes } from "../../../../shared/native/nativeTypes";
import { IOS_NATIVE_REGISTRY } from "./iosNativeRegistry";
import { DARWIN_CONSTANTS } from "./iosSystemConstants.generated";
import { KNOWN_FUNCTIONS } from "./iosKnownFunctions.generated";

const registry = IOS_NATIVE_REGISTRY;

function valueOf(type: string, value: NativePointer, settings: Partial<DecoderSettings> = {}): any {
  const decoder = new NativeDecoderResolver({ type, settings: { ...DEFAULT_BASE_DECODER_SETTINGS, ...settings } }, registry).resolveDecoder();
  return decoder.decode(value).value;
}

const libc = <R extends NativeFunctionReturnType, A extends NativeFunctionArgumentType[] | []>(name: string, ret: R, args: A) =>
  new NativeFunction(Module.getGlobalExportByName(name), ret, args);

// The structs are tested with what the C library itself writes into them.
describe("IOS_NATIVE_REGISTRY", () => {
  it("has the names of POSIX", () => {
    const types = new CTypes(registry);
    const shapeOf = (type: string) => types.shapeOf(type);
    expect(shapeOf("pid_t")).toEqual({ kind: "value", type: "int" });
    expect(shapeOf("socklen_t")).toEqual({ kind: "value", type: "uint" });
    expect(shapeOf("in_port_t")).toEqual({ kind: "value", type: "uint16" });
    expect(shapeOf("ino_t")).toEqual({ kind: "value", type: "uint64" });
    expect(shapeOf("off_t")).toEqual({ kind: "value", type: "long" });
  });

  it("has functions whose values all have a decoder", () => {
    for (const { modules, functions } of registry.functions) {
      for (const symbol of Object.keys(functions)) {
        const moduleName = modules?.[0].replace("*", "") ?? "libapp.so";
        const { params, returns } = knownDeclaration(registry.functions, moduleName, symbol, DEFAULT_BASE_DECODER_SETTINGS)!;
        for (const value of returns ? [...params!, returns] : params!)
          expect(() => new NativeDecoderResolver(value, registry).resolveDecoder()).not.toThrow();
      }
    }
  });

  it("has the constants and the structs of this architecture", () => {
    expect(registry.constants?.errnoNames[2]).toBe("ENOENT");
    expect(Object.keys(registry.types)).toContain("struct stat");
  });

  it("has structs whose fields all have a place and a decoder", () => {
    const warnSpy = spyOn(logger, "warn");
    try {
      const layouts = new StructLayouts(new CTypes(registry));
      for (const [name, definition] of Object.entries(registry.types)) {
        if (typeof definition === "string" || !("fields" in definition)) continue;
        const { size, fields } = layouts.layoutOf(name, definition);
        expect(Object.keys(valueOf(`${name} *`, Memory.alloc(size)))).toEqual(fields.map((field) => field.name));
      }
      expect(warnSpy.mock.calls).toEqual([]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("decodes what uname() and gmtime_r() write", () => {
    const name = Memory.alloc(2048);
    libc("uname", "int", ["pointer"])(name);
    expect(valueOf("struct utsname *", name).sysname).toBe("Darwin");
    expect(valueOf("struct utsname *", name).machine).toMatch(/\w+/);

    const time = Memory.alloc(8);
    time.writeS64(365 * 86400 + 3661);
    const tm = Memory.alloc(256);
    libc("gmtime_r", "pointer", ["pointer", "pointer"])(time, tm);
    expect(valueOf("struct tm *", tm)).toMatchObject({ tm_sec: 1, tm_min: 1, tm_hour: 1, tm_mday: 1, tm_mon: 0, tm_year: 71, tm_gmtoff: 0 });
  });

  it("decodes what stat() writes, with the structs in it", () => {
    const buffer = Memory.alloc(512);
    expect(libc("stat", "int", ["pointer", "pointer"])(Memory.allocUtf8String(Process.getTmpDir()), buffer)).toBe(0);
    const stat = valueOf("struct stat *", buffer);

    expect(stat.st_mode & 0o170000).toBe(0o040000);
    expect(Number(stat.st_nlink)).toBeGreaterThan(0);
    const modified = stat.st_mtimespec;
    expect(Number(modified.tv_sec)).toBeGreaterThan(0);
    expect(Number(modified.tv_nsec)).toBeLessThan(1_000_000_000);
  });

  it("decodes the size of a file that stat() writes, and what getpwuid() returns", () => {
    const path = `${Process.getTmpDir()}/frooky-stat`;
    const buffer = Memory.alloc(512);
    File.writeAllBytes(path, Array(1234).fill(0));
    try {
      libc("stat", "int", ["pointer", "pointer"])(Memory.allocUtf8String(path), buffer);
    } finally {
      libc("unlink", "int", ["pointer"])(Memory.allocUtf8String(path));
    }
    expect(Number(valueOf("struct stat *", buffer).st_size)).toBe(1234);

    const root = { pw_name: "root", pw_uid: 0, pw_gid: 0, pw_dir: "/var/root", pw_shell: "/bin/sh" };
    expect(valueOf("struct passwd *", libc("getpwuid", "pointer", ["uint"])(0))).toMatchObject(root);
  });

  it("decodes the list getaddrinfo() returns, by a pointer to its pointer", () => {
    const result = Memory.alloc(Process.pointerSize);
    const getaddrinfo = libc("getaddrinfo", "int", ["pointer", "pointer", "pointer", "pointer"]);
    expect(getaddrinfo(Memory.allocUtf8String("127.0.0.1"), Memory.allocUtf8String("443"), NULL, result)).toBe(0);
    try {
      const info = valueOf("struct addrinfo **", result);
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
    address.add(1).writeU8(2);
    address.add(2).writeU16(0xbb01);

    for (const type of ["struct sockaddr *", "const struct sockaddr_in *", "struct sockaddr_storage *"]) {
      expect(valueOf(type, address)).toBe("10.0.2.16:443");
    }
  });
});

describe("the C types of Apple", () => {
  it("are those of 64-bit iOS", () => {
    expect(valueOf("NSInteger", ptr(-1))).toBe(-1);
    expect(valueOf("CFIndex", ptr(-1))).toBe(-1);
    expect(["OSStatus", "SInt32"].map((type) => valueOf(type, ptr("0xffffffff")))).toEqual([-1, -1]);
    expect(valueOf("BOOL", ptr(1))).toBe(true);
    expect(valueOf("CGFloat", ptr("0x3ff8000000000000"))).toBe(1.5);
    expect(valueOf("const unichar *", Memory.allocUtf16String("Grüße 📱"))).toBe("Grüße 📱");
    expect(valueOf("block", ptr(0x1234))).toBe("0x1234");
  });

  it("are integers of the size in the SDK for enums and options", () => {
    expect(valueOf("NSComparisonResult", ptr(-1))).toBe(-1);
    expect(valueOf("CLAuthorizationStatus", ptr("0xffffffff"))).toBe(-1);
  });
});

describe("the constants of iOS", () => {
  const namesOf = (name: NativeBitmaskPresetName, bits: number) => valueOf("int", ptr(bits), { decoder: { bitmask: name } });

  it("have the values of iOS", () => {
    expect(namesOf("openFlags", 0x601)).toEqual(["O_WRONLY", "O_CREAT", "O_TRUNC"]);
    expect(namesOf("openFlags", 0)).toEqual(["O_RDONLY"]);
    expect(namesOf("openFlags", 0x1000002)).toEqual(["O_RDWR", "O_CLOEXEC"]);
    expect(namesOf("openFlags", 0x100000)).toEqual(["O_RDONLY", "O_DIRECTORY"]);
    expect(namesOf("openFlags", 0x40100000)).toEqual(["O_RDONLY", "O_SEARCH"]);
    expect(namesOf("mmapProt", 5)).toEqual(["PROT_READ", "PROT_EXEC"]);
    expect(namesOf("mmapFlags", 0x1002)).toEqual(["MAP_PRIVATE", "MAP_ANONYMOUS"]);
    expect(namesOf("dlopenFlags", 0xa)).toEqual(["RTLD_NOW", "RTLD_GLOBAL"]);
    expect(namesOf("socketType", 1)).toEqual(["SOCK_STREAM"]);
    expect(valueOf("int", ptr(30), { decoder: { constant: "socketDomain" } })).toBe("AF_INET6");
  });

  it("are the same on both architectures", () => {
    const flags = (arch: string, preset: NativeBitmaskPresetName, bits: number) =>
      decodeBitmask(uint64(bits), DARWIN_CONSTANTS[arch].presets[preset], 32);
    for (const arch of ["arm64", "x64"]) expect(flags(arch, "openFlags", 0x100000)).toEqual(["O_RDONLY", "O_DIRECTORY"]);
  });

  it("name an errno", () => {
    for (const { errnoNames } of Object.values(DARWIN_CONSTANTS))
      expect([errnoNames[2], errnoNames[11], errnoNames[13], errnoNames[61]]).toEqual(["ENOENT", "EDEADLK", "EACCES", "ECONNREFUSED"]);
  });
});

describe("KNOWN_FUNCTIONS of iOS", () => {
  const declarationOf = (module: string, symbol: string) => knownDeclaration(KNOWN_FUNCTIONS, module, symbol, DEFAULT_BASE_DECODER_SETTINGS)!;

  it("names the constants as the headers of CommonCrypto and Security do", () => {
    const shown = (module: string, symbol: string, name: string, values: number[]) => {
      const { params, returns } = declarationOf(module, symbol);
      const decoder = new NativeDecoderResolver(
        name === "$ret" ? returns! : params!.find((param) => param.name === name)!,
        registry,
      ).resolveDecoder();
      return values.map((number) => decoder.decode(ptr(number)).value);
    };
    expect(shown("libcommonCrypto.dylib", "CCCrypt", "op", [0, 1])).toEqual(["kCCEncrypt", "kCCDecrypt"]);
    expect(shown("libcommonCrypto.dylib", "CCCrypt", "alg", [0, 1, 2, 3, 4])).toEqual(
      ["AES", "DES", "3DES", "CAST", "RC4"].map((name) => `kCCAlgorithm${name}`),
    );
    expect(shown("libcommonCrypto.dylib", "CCCrypt", "options", [1, 2])).toEqual([["kCCOptionPKCS7Padding"], ["kCCOptionECBMode"]]);
    expect(shown("Security", "SecItemCopyMatching", "$ret", [0, -25299, -25300, -34018])).toEqual(
      ["Success", "DuplicateItem", "ItemNotFound", "MissingEntitlement"].map((name) => `errSec${name}`),
    );
    const trustResult = (number: number) => {
      const result = declarationOf("Security", "SecTrustGetTrustResult").params![1];
      return new NativeDecoderResolver(result, registry).resolveDecoder().decode(Memory.alloc(4).writeU32(number)).value;
    };
    expect([1, 4, 5].map(trustResult)).toEqual(["Proceed", "Unspecified", "RecoverableTrustFailure"].map((name) => `kSecTrustResult${name}`));
  });

  it("names the parameters in the order of the function", () => {
    expect(declarationOf("Security", "SecItemUpdate").params!.map(({ name }) => name)).toEqual(["query", "attributesToUpdate"]);
  });

  it("names functions that the system exports", () => {
    const missing = KNOWN_FUNCTIONS.filter(({ modules }) => modules !== undefined)
      .flatMap(({ functions }) => Object.keys(functions))
      .filter((symbol) => Module.findGlobalExportByName(symbol) === null);
    expect(missing).toEqual([]);
  });
});
