import { toHex } from "../../../../shared/bytes";
import { decodeBitmask } from "../../../../shared/decoders/framework/constantNames";
import { DEFAULT_BASE_DECODER_SETTINGS, DEFAULT_HOOK_SETTINGS } from "../../../../shared/defaultValues";
import type { DecoderSettings, NativeBitmaskPresetName } from "../../../../shared/frookySettings";
import { logger } from "../../../../shared/logger";
import { NativeDecoderResolver } from "../../../../shared/native/decoders/framework/nativeDecoderResolver";
import { knownDeclaration } from "../../../../shared/native/knownFunctions";
import { StructLayouts } from "../../../../shared/native/nativeStructs";
import { CTypes } from "../../../../shared/native/nativeTypes";
import { ANDROID_NATIVE_REGISTRY } from "./androidNativeRegistry";
import { LINUX_CONSTANTS } from "./androidSystemConstants.generated";
import type { AgentContext } from "../../../../shared/hook/agentContext";
import type { NativeHookEvent } from "../../../../shared/native/hook/nativeHookEvent";
import { NativeHookManager } from "../../../../shared/native/hook/nativeHookManager";
import { isWaiting } from "../../../../shared/hook/hookManager";
import { KNOWN_FUNCTIONS } from "./androidKnownFunctions.generated";
import { sleepMilliseconds } from "../../../../shared/utils";

const registry = ANDROID_NATIVE_REGISTRY;

function valueOf(type: string, value: NativePointer, settings: Partial<DecoderSettings> = {}): any {
  const decoder = new NativeDecoderResolver({ type, settings: { ...DEFAULT_BASE_DECODER_SETTINGS, ...settings } }, registry).resolveDecoder();
  return decoder.decode(value).value;
}

const libc = <R extends NativeFunctionReturnType, A extends NativeFunctionArgumentType[] | []>(name: string, ret: R, args: A) =>
  new NativeFunction(Module.getGlobalExportByName(name), ret, args);

// A new hook only takes effect once no thread runs a JavaScript callback, so call until it fires.
async function untilHooked(call: () => void, fired: () => boolean): Promise<void> {
  while (!fired()) {
    call();
    await sleepMilliseconds(5);
  }
}

// The events of the calls of `symbol` with `isOurs` arguments, hooked without `params` and `returns`.
async function eventOf(symbol: string, call: () => void, isOurs: (event: NativeHookEvent) => boolean, module = "libc.so"): Promise<NativeHookEvent> {
  const events: NativeHookEvent[] = [];
  const agent = { addEventToLog: (event: NativeHookEvent) => isOurs(event) && events.push(event) } as unknown as AgentContext;
  const stackTrace = { build: () => ({ java: [], native: [] }) };
  const manager = new NativeHookManager(stackTrace, agent, ANDROID_NATIVE_REGISTRY);
  const declaration = { module, symbol, hookSettings: DEFAULT_HOOK_SETTINGS, decoderSettings: DEFAULT_BASE_DECODER_SETTINGS };
  const [resolution] = await manager.resolveHooks([declaration]);
  const hooks = await resolution;
  if (isWaiting(hooks) || !hooks) throw new Error(`${symbol} isn't resolved`);
  manager.registerHooks(hooks);
  try {
    await untilHooked(call, () => events.length > 0);
  } finally {
    manager.unregisterHooks(hooks);
  }
  return events[0];
}

const text = (value: string) => Memory.allocUtf8String(value);

// What a call with these arguments shows, by the names of the parameters.
async function valuesOfCall(
  symbol: string,
  [returnType, ...types]: [NativeFunctionReturnType, ...NativeFunctionArgumentType[]],
  args: NativeFunctionArgumentValue[],
  isOurs: (argsIn: Record<string, unknown>) => boolean = () => true,
  module = "libc.so",
): Promise<{ in: Record<string, unknown>; out: Record<string, unknown>; ret: unknown }> {
  const byName = (values: NativeHookEvent["argsIn"]) => Object.fromEntries((values ?? []).map(({ name, value }) => [name, value]));
  const address = Process.getModuleByName(module).getExportByName(symbol);
  const native = new NativeFunction(address, returnType, types) as unknown as (...args: NativeFunctionArgumentValue[]) => unknown;
  const event = await eventOf(
    symbol,
    () => void native(...args),
    ({ argsIn }) => isOurs(byName(argsIn)),
    module,
  );
  return { in: byName(event.argsIn), out: byName(event.argsOut), ret: event.returnValue?.value };
}

// The structs are tested with what the C library itself writes into them.
describe("ANDROID_NATIVE_REGISTRY", () => {
  it("has the names of POSIX", () => {
    const types = new CTypes(registry);
    const shapeOf = (type: string) => types.shapeOf(type);
    expect(shapeOf("pid_t")).toEqual({ kind: "value", type: "int" });
    expect(shapeOf("socklen_t")).toEqual({ kind: "value", type: "uint" });
    expect(shapeOf("in_port_t")).toEqual({ kind: "value", type: "uint16" });
    expect(shapeOf("ino_t")).toEqual({ kind: "value", type: "uint64" });
    expect(shapeOf("off_t")).toEqual({ kind: "value", type: "long" });
    expect(shapeOf("time_t")).toEqual({ kind: "value", type: "long" });
    for (const type of ["uid_t", "gid_t", "mode_t"]) expect(shapeOf(type)).toEqual({ kind: "value", type: "uint" });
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
    expect(valueOf("struct utsname *", name).sysname).toBe("Linux");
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
    const modified = stat.st_mtim;
    expect(Number(modified.tv_sec)).toBeGreaterThan(0);
    expect(Number(modified.tv_nsec)).toBeLessThan(1_000_000_000);
  });

  it("decodes what getpwuid() and readdir() return", () => {
    const root = libc("getpwuid", "pointer", ["uint"])(0);
    expect(valueOf("struct passwd *", root)).toMatchObject({ pw_name: "root", pw_uid: 0, pw_gid: 0, pw_dir: "/", pw_shell: "/bin/sh" });

    const directory = libc("opendir", "pointer", ["pointer"])(Memory.allocUtf8String("/proc/self"));
    try {
      const DT_DIR = 4;
      expect(valueOf("struct dirent *", libc("readdir", "pointer", ["pointer"])(directory))).toMatchObject({ d_name: ".", d_type: DT_DIR });
    } finally {
      libc("closedir", "int", ["pointer"])(directory);
    }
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
    address.add(0).writeU8(2);
    address.add(2).writeU16(0xbb01);

    for (const type of ["struct sockaddr *", "const struct sockaddr_in *", "struct sockaddr_storage *"]) {
      expect(valueOf(type, address)).toBe("10.0.2.16:443");
    }
  });
});

describe("the types of JNI", () => {
  it("are those of jni.h", () => {
    expect(valueOf("jint", ptr("0xffffffff"))).toBe(-1);
    expect(valueOf("jlong", ptr(5))).toBe(5);
    expect([ptr(1), ptr(0)].map((value) => valueOf("jboolean", value))).toEqual([true, false]);
    expect(["jsize", "jshort", "jbyte"].map((type) => valueOf(type, ptr("0xffffffff")))).toEqual([-1, -1, -1]);
    expect(valueOf("jfloat", ptr("0x3fc00000"))).toBe(1.5);
    expect(valueOf("jdouble", ptr("0x3ff8000000000000"))).toBe(1.5);
    expect(valueOf("const jchar *", Memory.allocUtf16String("Grüße 📱"))).toBe("Grüße 📱");
    expect(valueOf("jbyte *", Memory.alloc(2).writeByteArray([0x00, 0xff]), { slice: { length: 2 } })).toBe("0x00ff");
    expect(valueOf("jmethodID", ptr(0x1234))).toBe("0x1234");
  });
});

describe("the constants of Android", () => {
  const namesOf = (name: NativeBitmaskPresetName, bits: number) => valueOf("int", ptr(bits), { decoder: { bitmask: name } });

  it("have the values of this architecture", () => {
    expect(namesOf("openFlags", 0x241)).toEqual(["O_WRONLY", "O_CREAT", "O_TRUNC"]);
    expect(namesOf("openFlags", 0)).toEqual(["O_RDONLY"]);
    expect(namesOf("openFlags", 0x80002)).toEqual(["O_RDWR", "O_CLOEXEC"]);
    expect(namesOf("openFlags", Process.arch === "arm64" ? 0x4000 : 0x10000)).toEqual(["O_RDONLY", "O_DIRECTORY"]);
    expect(namesOf("openFlags", 0x101001)).toEqual(["O_WRONLY", "O_SYNC"]); // Which includes O_DSYNC.
    expect(namesOf("mmapProt", 3)).toEqual(["PROT_READ", "PROT_WRITE"]);
    expect(namesOf("mmapProt", 0)).toEqual(["PROT_NONE"]);
    expect(namesOf("mmapFlags", 0x22)).toEqual(["MAP_PRIVATE", "MAP_ANONYMOUS"]);
    expect(namesOf("dlopenFlags", 0x102)).toEqual(["RTLD_NOW", "RTLD_GLOBAL"]);
    expect(namesOf("socketType", 0x80001)).toEqual(["SOCK_STREAM", "SOCK_CLOEXEC"]);
    expect(valueOf("int", ptr(10), { decoder: { constant: "socketDomain" } })).toBe("AF_INET6");
  });

  it("differ between the architectures", () => {
    const flags = (arch: string, bits: number) => decodeBitmask(uint64(bits), LINUX_CONSTANTS[arch].presets.openFlags, 32);
    expect(flags("arm64", 0x4000)).toEqual(["O_RDONLY", "O_DIRECTORY"]);
    expect(flags("x64", 0x10000)).toEqual(["O_RDONLY", "O_DIRECTORY"]);
  });

  it("name an errno on each of them", () => {
    for (const { errnoNames } of Object.values(LINUX_CONSTANTS))
      expect([errnoNames[2], errnoNames[11], errnoNames[13], errnoNames[111]]).toEqual(["ENOENT", "EAGAIN", "EACCES", "ECONNREFUSED"]);
  });
});

describe("KNOWN_FUNCTIONS of Android", () => {
  it("names functions that the system's libraries export", () => {
    const missing = KNOWN_FUNCTIONS.flatMap(({ modules, functions }) =>
      (modules ?? []).flatMap((name) => {
        const module = Process.getModuleByName(name.replace("*", ""));
        return Object.keys(functions).filter((symbol) => module.findExportByName(symbol) === null);
      }),
    );
    expect(missing).toEqual([]);
  });

  it("decodes open()", async () => {
    const open = libc("open", "int", ["pointer", "int"]);
    const missing = "/frooky/missing";
    const event = await eventOf(
      "open",
      () => open(Memory.allocUtf8String(missing), 0x80000),
      ({ argsIn }) => argsIn?.[0].value === missing,
    );
    expect(event.argsIn?.[1]).toEqual({ type: "int", name: "flags", value: ["O_RDONLY", "O_CLOEXEC"] });
    expect(event.returnValue).toMatchObject({ value: { fd: -1, path: null }, errno: { name: "ENOENT" } });
  });

  it("shows the types of the header, also of a pointer that is only an address", () => {
    const typesOf = (symbol: string) => {
      const { params, returns } = knownDeclaration(KNOWN_FUNCTIONS, "libc.so", symbol, DEFAULT_BASE_DECODER_SETTINGS)!;
      return [...params!.map(({ type }) => type), returns?.type];
    };
    expect(typesOf("connect")).toEqual(["int", "const struct sockaddr *", "socklen_t", "int"]);
    expect(typesOf("getsockname")).toEqual(["int", "struct sockaddr *", "socklen_t *", "int"]);
    expect(typesOf("creat")).toEqual(["const char *", "mode_t", "int"]);
    const text = Memory.allocUtf8String("text");
    for (const type of ["const char *", "unsigned char *", "const void **"]) {
      expect(valueOf(type, text, { decoder: "reference" })).toBe(text.toString());
      expect(valueOf(type, NULL, { decoder: "reference" })).toBeNull();
    }
  });

  it("names the constants as the headers of Linux and SQLite do", () => {
    const shown = (module: string, symbol: string, name: string, values: number[]) => {
      const { params, returns } = knownDeclaration(KNOWN_FUNCTIONS, module, symbol, DEFAULT_BASE_DECODER_SETTINGS)!;
      const value = name === "$ret" ? returns! : params!.find((param) => param.name === name)!;
      const decoder = new NativeDecoderResolver(value, registry).resolveDecoder();
      return values.map((number) => decoder.decode(ptr(number)).value);
    };
    const signals = ["HUP", "INT", "QUIT", "ILL", "TRAP", "ABRT", "BUS", "FPE", "KILL", "USR1", "SEGV", "USR2", "PIPE", "ALRM", "TERM"];
    const numbers = signals.map((_, i) => i + 1);
    expect(shown("libc.so", "kill", "signal", numbers)).toEqual(signals.map((name) => `SIG${name}`));
    expect(shown("libc.so", "access", "mode", [0, 1, 2, 4, 6])).toEqual([["F_OK"], ["X_OK"], ["W_OK"], ["R_OK"], ["W_OK", "R_OK"]]);
    expect(shown("libsqlite.so", "sqlite3_step", "$ret", [1, 3, 5, 6, 100, 101])).toEqual(
      ["ERROR", "PERM", "BUSY", "LOCKED", "ROW", "DONE"].map((name) => `SQLITE_${name}`),
    );
    expect(shown("libsqlite.so", "sqlite3_open_v2", "flags", [1, 6])).toEqual([
      ["SQLITE_OPEN_READONLY"],
      ["SQLITE_OPEN_READWRITE", "SQLITE_OPEN_CREATE"],
    ]);
  });

  it("knows what every type of a known function is", () => {
    const types = KNOWN_FUNCTIONS.flatMap(({ functions }) => Object.values(functions)).flatMap(({ params }) =>
      params.map((param) => (param as string[])[0]),
    );
    const shapes = new CTypes(ANDROID_NATIVE_REGISTRY);
    expect([...new Set(types)].filter((type) => shapes.shapeOf(type).kind === "unknown")).toEqual([]);
  });

  it("decodes the struct stat() wrote, after the call", async () => {
    const stat = libc("stat", "int", ["pointer", "pointer"]);
    const event = await eventOf(
      "stat",
      () => stat(Memory.allocUtf8String("/system"), Memory.alloc(256)),
      ({ argsIn }) => argsIn?.[0].value === "/system",
    );
    expect(event.argsIn).toHaveLength(1);
    expect(event.argsOut).toMatchObject([{ type: "struct stat *", name: "buf", value: { st_uid: 0 } }]);
    const written = event.argsOut![0].value as { st_mode: number; st_mtim: { tv_sec: string } };
    expect(written.st_mode & 0o170000).toBe(0o040000);
    expect(Number(written.st_mtim.tv_sec)).toBeGreaterThan(0);
  });

  it("decodes the structs uname() and poll() fill, poll() as an array before and after the call", async () => {
    const uname = libc("uname", "int", ["pointer"]);
    const name = await eventOf(
      "uname",
      () => uname(Memory.alloc(512)),
      () => true,
    );
    expect(name.argsOut).toMatchObject([{ type: "struct utsname *", name: "buf", value: { sysname: "Linux" } }]);

    const fds = Memory.alloc(16);
    fds.writeS32(-1);
    fds.add(8).writeS32(-1);
    const poll = libc("poll", "int", ["pointer", "uint", "int"]);
    const polled = await eventOf(
      "poll",
      () => poll(fds, 2, 0),
      ({ argsIn }) => argsIn?.[1].value === 2 && argsIn[2].value === 0,
    );
    const unused = { fd: { fd: -1, path: null }, events: 0, revents: 0 };
    expect(polled.argsIn?.[0]).toEqual({ type: "struct pollfd *", name: "fds", value: [unused, unused] });
    expect(polled.argsOut).toEqual([{ type: "struct pollfd *", name: "fds", value: [unused, unused] }]);
  });

  it("decodes what read() wrote to the buffer", async () => {
    const fds = Memory.alloc(8);
    libc("pipe", "int", ["pointer"])(fds);
    const [readEnd, writeEnd] = [fds.readS32(), fds.add(4).readS32()];
    const write = libc("write", "int", ["int", "pointer", "size_t"]);
    const read = libc("read", "int", ["int", "pointer", "size_t"]);
    const buffer = Memory.alloc(64);
    const event = await eventOf(
      "read",
      () => {
        write(writeEnd, Memory.allocUtf8String("frooky"), 6);
        read(readEnd, buffer, 64);
      },
      ({ argsIn }) => (argsIn![0].value as { fd: number }).fd === readEnd,
    );
    const close = libc("close", "int", ["int"]);
    close(readEnd);
    close(writeEnd);
    expect(event.argsOut).toEqual([{ type: "void *", name: "buf", value: "frooky" }]);
    expect(event.returnValue).toEqual({ type: "ssize_t", value: 6, errno: null });
  });

  it("decodes the old and the new path of rename()", async () => {
    const rename = libc("rename", "int", ["pointer", "pointer"]);
    const event = await eventOf(
      "rename",
      () => rename(Memory.allocUtf8String("/frooky/old"), Memory.allocUtf8String("/frooky/new")),
      ({ argsIn }) => String(argsIn?.[0].value).startsWith("/frooky/"),
    );
    expect(event.argsIn).toEqual([
      { type: "const char *", name: "oldpath", value: "/frooky/old" },
      { type: "const char *", name: "newpath", value: "/frooky/new" },
    ]);
    expect(event.returnValue).toMatchObject({ value: -1, errno: { name: "ENOENT" } });
  });

  it("decodes only the bytes that EVP_EncryptUpdate() wrote", async () => {
    const crypto = Process.getModuleByName("libcrypto.so");
    const evp = <A extends NativeFunctionArgumentType[] | []>(name: string, args: A) =>
      new NativeFunction(crypto.getExportByName(name), "pointer", args);
    const cipher = evp("EVP_aes_128_ecb", [])();
    const context = evp("EVP_CIPHER_CTX_new", [])();
    const init = evp("EVP_EncryptInit_ex", ["pointer", "pointer", "pointer", "pointer", "pointer"]);
    const update = evp("EVP_EncryptUpdate", ["pointer", "pointer", "pointer", "pointer", "int"]);
    const [key, zeros, output, outputLength] = [16, 20, 64, 4].map((size) => Memory.alloc(size));
    const event = await eventOf(
      "EVP_EncryptUpdate",
      () => {
        init(context, cipher, NULL, key, NULL);
        update(context, output, outputLength, zeros, 20);
      },
      ({ argsIn }) => argsIn?.[0].value === context.toString(),
      crypto.name,
    );
    evp("EVP_CIPHER_CTX_free", ["pointer"])(context);
    // One block of 16 bytes, the other 4 bytes wait for the next call.
    expect(event.argsOut?.map(({ name, value }) => [name, value])).toEqual([
      ["out", "0x66e94bd4ef8a2c3b884cfa59ca342b2e"],
      ["outl", 16],
    ]);
  });

  it("decodes the texts and the bytes that are compared, and the text that is found", async () => {
    const [stored, entered] = ["frooky-1234", "frooky-9999"].map((text) => Memory.allocUtf8String(text));
    const texts = [
      { type: "const char *", name: "s1", value: "frooky-1234" },
      { type: "const char *", name: "s2", value: "frooky-9999" },
    ];
    const compare = (symbol: string, call: () => void) => eventOf(symbol, call, ({ argsIn }) => String(argsIn?.[0].value).startsWith("frooky-"));

    for (const symbol of ["strcmp", "strcasecmp"]) {
      const event = await compare(symbol, () => void libc(symbol, "int", ["pointer", "pointer"])(stored, entered));
      expect(event.argsIn).toEqual(texts);
      expect(Number(event.returnValue!.value)).toBeLessThan(0);
    }
    const strncmp = await compare("strncmp", () => void libc("strncmp", "int", ["pointer", "pointer", "size_t"])(stored, entered, 7));
    expect(strncmp.argsIn).toEqual([...texts, { type: "unsigned long", name: "n", value: 7 }]);
    expect(strncmp.returnValue).toEqual({ type: "int", value: 0 });
    const memcmp = await compare("memcmp", () => void libc("memcmp", "int", ["pointer", "pointer", "size_t"])(stored, entered, 9));
    expect(memcmp.argsIn!.map(({ value }) => value)).toEqual(["frooky-12", "frooky-99", 9]);
    const strstr = await compare("strstr", () => void libc("strstr", "pointer", ["pointer", "pointer"])(stored, Memory.allocUtf8String("12")));
    expect(strstr.returnValue).toEqual({ type: "char *", value: "1234" });
  });

  it("decodes the lines that fgets() reads, and null at the end of the file", async () => {
    const path = `${Process.getTmpDir()}/frooky-fgets`;
    File.writeAllText(path, "first line\n");
    const fopen = libc("fopen", "pointer", ["pointer", "pointer"]);
    const fgets = libc("fgets", "pointer", ["pointer", "int", "pointer"]);
    const buffer = Memory.alloc(99);
    const lines: unknown[] = [];
    try {
      await eventOf(
        "fgets",
        () => {
          const stream = fopen(Memory.allocUtf8String(path), Memory.allocUtf8String("r"));
          fgets(buffer, 99, stream);
          fgets(buffer, 99, stream);
          libc("fclose", "int", ["pointer"])(stream);
        },
        ({ argsIn, returnValue }) => argsIn?.[1].value === 99 && lines.push(returnValue!.value) >= 2,
      );
    } finally {
      libc("unlink", "int", ["pointer"])(Memory.allocUtf8String(path));
    }
    expect(lines.slice(0, 2)).toEqual(["first line\n", null]);
  });

  it("decodes random numbers, and random bytes as hex", async () => {
    libc("srand", "void", ["uint"])(1);
    const rand = await eventOf(
      "rand",
      () => void libc("rand", "int", [])(),
      () => true,
    );
    expect(rand.returnValue).toMatchObject({ type: "int" });
    expect(Number(rand.returnValue!.value)).toBeGreaterThan(0);

    const buffer = Memory.alloc(7);
    const bytes = () => toHex(new Uint8Array(buffer.readByteArray(7)!));
    const random = await eventOf(
      "arc4random_buf",
      () => libc("arc4random_buf", "void", ["pointer", "size_t"])(buffer, 7),
      ({ argsIn }) => argsIn?.[0].value === 7,
    );
    expect(random.argsOut?.[0].value).toMatch(/^0x[0-9a-f]{14}$/);

    const crypto = Process.getModuleByName("libcrypto.so");
    const event = await eventOf(
      "RAND_bytes",
      () => void new NativeFunction(crypto.getExportByName("RAND_bytes"), "int", ["pointer", "size_t"])(buffer, 7),
      ({ argsOut }) => argsOut?.[0].value === bytes(),
      crypto.name,
    );
    expect(event).toMatchObject({ argsIn: [{ name: "num", value: 7 }], returnValue: { value: 1 } });
  });

  it("knows RAND_bytes() and HMAC() only in a library with the name of OpenSSL's", () => {
    const isKnown = (module: string) =>
      ["RAND_bytes", "HMAC"].map((symbol) => knownDeclaration(KNOWN_FUNCTIONS, module, symbol, DEFAULT_BASE_DECODER_SETTINGS) !== undefined);
    expect(["libcrypto.so", "libcrypto.1.1.so", "libapp.so"].map(isKnown)).toEqual([
      [true, true],
      [true, true],
      [false, false],
    ]);
  });

  it("decodes a derived key, an HMAC and what AES-GCM encrypts, with keys and nonces as hex", async () => {
    const crypto = Process.getModuleByName("libcrypto.so");
    const call = <A extends NativeFunctionArgumentType[] | []>(name: string, args: A) =>
      new NativeFunction(crypto.getExportByName(name), "pointer", args);
    const sha256 = call("EVP_sha256", [])();
    const [password, salt, key, data] = ["password", "salt", "k".repeat(16), "frooky"].map((text) => Memory.allocUtf8String(text));
    const [out, length] = [Memory.alloc(64), Memory.alloc(8)];
    const valuesOf = (values: { name?: string; value?: unknown }[] | undefined) =>
      Object.fromEntries(values!.map(({ name, value }) => [name, value]));

    const pbkdf2 = await eventOf(
      "PKCS5_PBKDF2_HMAC",
      () =>
        void call("PKCS5_PBKDF2_HMAC", ["pointer", "size_t", "pointer", "size_t", "uint32", "pointer", "size_t", "pointer"])(
          ...([password, 8, salt, 4, 1, sha256, 20, out] as const),
        ),
      () => true,
      crypto.name,
    );
    expect(valuesOf(pbkdf2.argsIn)).toMatchObject({ pass: "password", salt: "0x73616c74", iter: 1, keylen: 20 });
    // RFC 7914, chapter 11, has the same start for another length.
    expect(valuesOf(pbkdf2.argsOut)).toEqual({ out: "0x120fb6cffcf8b32c43e7225256c4f837a86548c9" });

    const hmac = await eventOf(
      "HMAC",
      () =>
        void call("HMAC", ["pointer", "pointer", "size_t", "pointer", "size_t", "pointer", "pointer"])(
          ...([sha256, key, 16, data, 6, out, length] as const),
        ),
      ({ argsIn }) => valuesOf(argsIn).data === "frooky",
      crypto.name,
    );
    expect(valuesOf(hmac.argsIn)).toMatchObject({ key: `0x${"6b".repeat(16)}`, key_len: 16, data_len: 6 });
    expect(valuesOf(hmac.argsOut)).toEqual({ md: toHex(new Uint8Array(out.readByteArray(32)!)), md_len: 32 });

    const context = Memory.alloc(1024);
    const init = await eventOf(
      "EVP_AEAD_CTX_init",
      () =>
        void call("EVP_AEAD_CTX_init", ["pointer", "pointer", "pointer", "size_t", "size_t", "pointer"])(
          ...([context, call("EVP_aead_aes_128_gcm", [])(), key, 16, 0, NULL] as const),
        ),
      () => true,
      crypto.name,
    );
    expect(valuesOf(init.argsIn)).toMatchObject({ key: `0x${"6b".repeat(16)}`, key_len: 16, impl: null });
    const seal = await eventOf(
      "EVP_AEAD_CTX_seal",
      () =>
        void call("EVP_AEAD_CTX_seal", ["pointer", "pointer", "pointer", "size_t", "pointer", "size_t", "pointer", "size_t", "pointer", "size_t"])(
          ...([context, out, length, 64, key, 12, data, 6, salt, 4] as const),
        ),
      ({ argsIn }) => valuesOf(argsIn).in === "frooky",
      crypto.name,
    );
    expect(valuesOf(seal.argsIn)).toMatchObject({ nonce: `0x${"6b".repeat(12)}`, in: "frooky", ad: "salt" });
    expect(valuesOf(seal.argsOut)).toEqual({ out: toHex(new Uint8Array(out.readByteArray(22)!)), out_len: 22 });
  });

  it("decodes the whole text of a log message, and only the format of __android_log_print()", async () => {
    const log = Process.getModuleByName("liblog.so");
    const print = new NativeFunction(log.getExportByName("__android_log_print"), "int", ["int", "pointer", "pointer", "...", "int"]);
    const [tag, format] = ["frooky-tag", "token %d"].map((text) => Memory.allocUtf8String(text));
    const printTwice = () => void print(4, tag, format, 42);

    const printed = await eventOf("__android_log_print", printTwice, ({ argsIn }) => argsIn?.[1].value === "frooky-tag", log.name);
    expect(printed.argsIn!.map(({ value }) => value)).toEqual(["ANDROID_LOG_INFO", "frooky-tag", "token %d"]);
    const isOurs = ({ argsIn }: NativeHookEvent) => (argsIn?.[0].value as { tag?: string } | null)?.tag === "frooky-tag";
    const written = await eventOf("__android_log_logd_logger", printTwice, isOurs, log.name);
    expect(written.argsIn![0]).toMatchObject({
      type: "const struct __android_log_message *",
      value: { priority: 4, tag: "frooky-tag", message: "token 42" },
    });
  });

  it("names the events that inotify_add_watch() waits for, and decodes an enum behind a pointer by its constants", async () => {
    const fd = libc("inotify_init", "int", [])();
    const event = await eventOf(
      "inotify_add_watch",
      () => void libc("inotify_add_watch", "int", ["int", "pointer", "uint32"])(fd, Memory.allocUtf8String("/proc/self/maps"), 0x21),
      ({ argsIn }) => argsIn?.[1].value === "/proc/self/maps",
    );
    libc("close", "int", ["int"])(fd);
    expect(event.argsIn![2].value).toEqual(["IN_ACCESS", "IN_OPEN"]);
    expect(valueOf("uint32_t *", Memory.alloc(4).writeU32(5), { decoder: { constant: { RECOVERABLE: 5 } } })).toBe("RECOVERABLE");
  });

  it("decodes the texts and the bytes that are copied and split", async () => {
    const source = text("frooky-copy");
    const target = Memory.alloc(64);
    const isCopy = ({ src }: Record<string, unknown>) => src === "frooky-copy";
    for (const symbol of ["strcpy", "strcat"]) {
      target.writeU8(0);
      expect((await valuesOfCall(symbol, ["pointer", "pointer", "pointer"], [target, source], isCopy)).ret).toMatch(/^(frooky-copy)+$/);
    }
    expect(await valuesOfCall("strncpy", ["pointer", "pointer", "pointer", "size_t"], [target, source, 6], isCopy)).toMatchObject({
      in: { n: 6 },
      ret: target.toString(),
    });
    for (const symbol of ["memcpy", "memmove"]) {
      const isOurs = ({ src }: Record<string, unknown>) => src === "frooky";
      expect((await valuesOfCall(symbol, ["pointer", "pointer", "pointer", "size_t"], [target, source, 6], isOurs)).in).toMatchObject({ n: 6 });
    }
    expect((await valuesOfCall("strlen", ["size_t", "pointer"], [source], ({ s }) => s === "frooky-copy")).ret).toBe(11);
    const split = await valuesOfCall("strtok", ["pointer", "pointer", "pointer"], [text("frooky"), text("-")], ({ str }) => str === "frooky");
    expect(split).toMatchObject({ in: { delim: "-" }, ret: "frooky" });
  });

  it("decodes the line that getline() reads", async () => {
    const path = `${Process.getTmpDir()}/frooky-getline`;
    File.writeAllText(path, "one line\n");
    const stream = libc("fopen", "pointer", ["pointer", "pointer"])(text(path), text("r"));
    const [line, size] = [Memory.alloc(8), Memory.alloc(8)];
    const shown: unknown[] = [];
    try {
      await eventOf(
        "getline",
        () => {
          libc("rewind", "void", ["pointer"])(stream);
          libc("getline", "long", ["pointer", "pointer", "pointer"])(line, size, stream);
        },
        ({ argsOut, returnValue }) => shown.push(argsOut?.[0].value, returnValue!.value) > 0,
      );
    } finally {
      libc("fclose", "int", ["pointer"])(stream);
      libc("unlink", "int", ["pointer"])(text(path));
    }
    expect(shown.slice(0, 2)).toEqual(["one line\n", 9]);
  });

  it("names the operations of fcntl(), epoll_ctl() and setsockopt(), and decodes the option", async () => {
    const isOurs = (argsIn: Record<string, any>) => (argsIn.fd as { fd: number }).fd === -1;
    expect((await valuesOfCall("fcntl", ["int", "int", "int"], [-1, 3], isOurs)).in.cmd).toBe("F_GETFL");
    const epoll = await valuesOfCall("epoll_ctl", ["int", "int", "int", "int", "pointer"], [-1, 1, -1, NULL], isOurs);
    expect(epoll.in).toMatchObject({ op: "EPOLL_CTL_ADD", event: null });
    const option = Memory.alloc(4).writeU32(0x01020304);
    const set = await valuesOfCall("setsockopt", ["int", "int", "int", "int", "pointer", "uint"], [-1, 6, 1, option, 4], isOurs);
    expect(set.in).toMatchObject({ level: "IPPROTO_TCP", optname: 1, optval: "0x04030201", optlen: 4 });
  });

  it("decodes the host and the port that getnameinfo() writes, and the address of inet_ntop()", async () => {
    const address = Memory.alloc(16);
    address.writeU16(2);
    address.add(2).writeByteArray([0x01, 0xbb, 127, 0, 0, 1]);
    const [host, port] = [Memory.alloc(64), Memory.alloc(64)];
    const numeric = 1 | 2;
    const names = await valuesOfCall(
      "getnameinfo",
      ["int", "pointer", "uint", "pointer", "size_t", "pointer", "size_t", "int"],
      [address, 16, host, 64, port, 64, numeric],
      ({ addr }) => addr === "127.0.0.1:443",
    );
    expect(names.out.host).toMatch(/^(127\.0\.0\.1|localhost)$/);
    expect(names.out.serv).toMatch(/^(443|https)$/);
    const printed = await valuesOfCall("inet_ntop", ["pointer", "int", "pointer", "pointer", "uint"], [2, address.add(4), host, 64]);
    expect(printed).toMatchObject({ in: { family: "AF_INET" }, ret: "127.0.0.1" });
  });

  it("decodes what the kernel writes: random bytes, an attribute of a file, and memory of a process", async () => {
    const buffer = Memory.alloc(256);
    const random = await valuesOfCall("getrandom", ["long", "pointer", "size_t", "uint"], [buffer, 7, 0], ({ buflen }) => buflen === 7);
    expect(random.out.buf).toMatch(/^0x[0-9a-f]{14}$/);
    const attribute = await valuesOfCall(
      "getxattr",
      ["long", "pointer", "pointer", "pointer", "size_t"],
      [text("/system/bin/sh"), text("security.selinux"), buffer, 256],
      ({ name }) => name === "security.selinux",
    );
    // "u:object_r:", with a null byte at the end of the whole value
    expect(attribute.out.value).toMatch(/^0x753a6f626a6563745f723a/);

    const vector = (base: NativePointer, length: number) => {
      const iovec = Memory.alloc(16);
      iovec.writePointer(base).add(8).writeU64(length);
      return iovec;
    };
    const [local, remote] = [vector(buffer, 6), vector(text("frooky"), 6)];
    const types: NativeFunctionArgumentType[] = ["int", "pointer", "ulong", "pointer", "ulong", "ulong"];
    const read = await valuesOfCall("process_vm_readv", ["long", ...types], [Process.id, local, 1, remote, 1, 0]);
    expect(read).toMatchObject({ in: { pid: Process.id, remote_iov: remote.toString() }, ret: 6 });
    expect(read.out.local_iov).toHaveLength(1);
  });

  it("decodes keys, blocks and control operations of the older functions of OpenSSL", async () => {
    const crypto = "libcrypto.so";
    const call = <A extends NativeFunctionArgumentType[] | []>(name: string, args: A) =>
      new NativeFunction(Process.getModuleByName(crypto).getExportByName(name), "pointer", args);
    const [cipher, sha256] = [call("EVP_aes_256_gcm", [])(), call("EVP_sha256", [])()];
    const [out, length, context] = [Memory.alloc(64), Memory.alloc(8), Memory.alloc(1024)];
    const hexOf = (pointer: NativePointer, size: number) => toHex(new Uint8Array(pointer.readByteArray(size)!));

    const derived = await valuesOfCall(
      "EVP_BytesToKey",
      ["int", "pointer", "pointer", "pointer", "pointer", "size_t", "uint", "pointer", "pointer"],
      [cipher, sha256, text("saltsalt"), text("frooky"), 6, 1, out, out.add(32)],
      () => true,
      crypto,
    );
    expect(derived).toMatchObject({ in: { salt: "0x73616c7473616c74", data: "frooky", count: 1 }, out: { key: hexOf(out, 32) }, ret: 32 });

    call("HMAC_CTX_init", ["pointer"])(context);
    const init = await valuesOfCall(
      "HMAC_Init_ex",
      ["int", "pointer", "pointer", "size_t", "pointer", "pointer"],
      [context, text("key!"), 4, sha256, NULL],
      () => true,
      crypto,
    );
    expect(init.in.key).toBe("0x6b657921");
    const final = await valuesOfCall("HMAC_Final", ["int", "pointer", "pointer", "pointer"], [context, out, length], () => true, crypto);
    expect(final.out.len).toBe(32);
    expect(final.out.md).toMatch(/^0x[0-9a-f]{64}$/);

    const schedule = Memory.alloc(512);
    call("AES_set_encrypt_key", ["pointer", "uint", "pointer"])(text("k".repeat(16)), 128, schedule);
    const block = await valuesOfCall(
      "AES_encrypt",
      ["void", "pointer", "pointer", "pointer"],
      [text("sixteen letters!"), out, schedule],
      ({ in: input }) => input === "sixteen letters!",
      crypto,
    );
    expect(block.out.out).toBe(hexOf(out, 16));

    const cipherContext = call("EVP_CIPHER_CTX_new", [])();
    call("EVP_DecryptInit_ex", ["pointer", "pointer", "pointer", "pointer", "pointer"])(cipherContext, cipher, NULL, NULL, NULL);
    const setTag = await valuesOfCall(
      "EVP_CIPHER_CTX_ctrl",
      ["int", "pointer", "int", "int", "pointer"],
      [cipherContext, 0x11, 16, text("tag of sixteen !")],
      () => true,
      crypto,
    );
    expect(setTag).toMatchObject({ in: { cmd: "EVP_CTRL_AEAD_SET_TAG", p2: "tag of sixteen !" }, ret: 1 });
  });

  it("decodes the address and the errno of connect()", async () => {
    const connect = libc("connect", "int", ["int", "pointer", "uint"]);
    const address = Memory.alloc(16);
    address.writeU16(2);
    address.add(2).writeByteArray([0x01, 0xbb, 127, 0, 0, 1]);
    const event = await eventOf(
      "connect",
      () => connect(-1, address, 16),
      ({ argsIn }) => argsIn?.[1].value === "127.0.0.1:443",
    );
    expect(event.returnValue).toMatchObject({ value: -1, errno: { name: "EBADF" } });
  });

  it("decodes the file open() opened, without an errno", async () => {
    const open = libc("open", "int", ["pointer", "int"]);
    const path = `/proc/${Process.id}/maps`;
    const event = await eventOf(
      "open",
      () => void libc("close", "int", ["int"])(open(Memory.allocUtf8String(path), 0)),
      ({ argsIn }) => argsIn?.[0].value === path,
    );
    expect(event.returnValue).toMatchObject({ value: { path }, errno: null });
  });

  it("decodes exactly the bytes of UTF-16 text that SQLite gets, or up to the terminator for a length of -1", async () => {
    const sqlite = Module.load("libsqlite.so");
    const open = new NativeFunction(sqlite.getExportByName("sqlite3_open"), "int", ["pointer", "pointer"]);
    const prepare = new NativeFunction(sqlite.getExportByName("sqlite3_prepare16_v2"), "int", ["pointer", "pointer", "int", "pointer", "pointer"]);
    const finalize = new NativeFunction(sqlite.getExportByName("sqlite3_finalize"), "int", ["pointer"]);
    const close = new NativeFunction(sqlite.getExportByName("sqlite3_close"), "int", ["pointer"]);
    const [database, statement] = [Memory.alloc(8), Memory.alloc(8)];
    open(Memory.allocUtf8String(":memory:"), database);
    const sql = Memory.allocUtf16String("SELECT 4242 -- rest");
    const decodeSql = async (byteLength: number) => {
      const event = await eventOf(
        "sqlite3_prepare16_v2",
        () => {
          prepare(database.readPointer(), sql, byteLength, statement, NULL);
          finalize(statement.readPointer());
        },
        ({ argsIn }) => String(argsIn?.[1].value).startsWith("SELECT 4242"),
        sqlite.name,
      );
      expect(event.returnValue?.value).toBe("SQLITE_OK");
      return event.argsIn![1].value;
    };
    const decoded = [await decodeSql(22), await decodeSql(-1)];
    close(database.readPointer());
    expect(decoded).toEqual(["SELECT 4242", "SELECT 4242 -- rest"]);
  });

  it("decodes the address getsockname() wrote", async () => {
    const fd = libc("socket", "int", ["int", "int", "int"])(2, 2, 0);
    const getsockname = libc("getsockname", "int", ["int", "pointer", "pointer"]);
    const address = Memory.alloc(128);
    const length = Memory.alloc(4);
    const event = await eventOf(
      "getsockname",
      () => {
        length.writeU32(128);
        getsockname(fd, address, length);
      },
      ({ argsIn }) => (argsIn![0].value as { fd: number }).fd === fd,
    );
    libc("close", "int", ["int"])(fd);
    expect(event.argsOut?.map(({ name, value }) => [name, value])).toEqual([
      ["addr", "0.0.0.0:0"],
      ["addrlen", 16],
    ]);
  });
});
