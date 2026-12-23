import { parseNativeFridaType, plainCharType } from "./nativeFridaType";

describe("plainCharType()", () => {
  it("is unsigned on arm64 Android devices only", () => {
    expect(plainCharType("linux", "arm64")).toBe("uchar");
    expect(plainCharType("linux", "x64")).toBe("char");
    expect(plainCharType("darwin", "arm64")).toBe("char");
  });
});

describe("parseNativeFridaType", () => {
  describe("fundamental types", () => {
    it("should resolve a plain type", () => {
      expect(parseNativeFridaType("short")).toBe("int16");
    });

    it("should resolve plain char by its sign on the platform, and the other chars always the same", () => {
      expect(parseNativeFridaType("char")).toBe(plainCharType());
      expect(["signed char", "unsigned char"].map(parseNativeFridaType)).toEqual(["int8", "uchar"]);
    });

    it("should be case-insensitive", () => {
      expect(parseNativeFridaType("INT")).toBe("int");
    });

    it("should trim surrounding whitespace", () => {
      expect(parseNativeFridaType(" int ")).toBe("int");
    });

    it("should collapse internal whitespace in multi-word declarations", () => {
      expect(parseNativeFridaType("unsigned    long")).toBe("ulong");
    });

    it("should resolve _Bool and boolean aliases to bool", () => {
      expect(parseNativeFridaType("_Bool")).toBe("bool");
      expect(parseNativeFridaType("boolean")).toBe("bool");
    });

    it("should resolve 'long long int' to the signed 64-bit type", () => {
      expect(parseNativeFridaType(" long long int ")).toBe("int64");
    });

    it("should resolve 'unsigned long long' to the unsigned 64-bit type", () => {
      expect(parseNativeFridaType("unsigned long long")).toBe("uint64");
    });

    it("should resolve short-form aliases", () => {
      expect(parseNativeFridaType("short")).toBe("int16");
      expect(parseNativeFridaType("unsigned short")).toBe("uint16");
    });

    it("should resolve the standard fixed-width typedefs", () => {
      expect(parseNativeFridaType("int8_t")).toBe("int8");
      expect(parseNativeFridaType("uint8_t")).toBe("uint8");
      expect(parseNativeFridaType("int32_t")).toBe("int32");
      expect(parseNativeFridaType("uint32_t")).toBe("uint32");
      expect(parseNativeFridaType("int64_t")).toBe("int64");
      expect(parseNativeFridaType("uint64_t")).toBe("uint64");
    });

    it("should resolve the pointer/word-sized typedefs", () => {
      expect(parseNativeFridaType("intptr_t")).toBe("long");
      expect(parseNativeFridaType("uintptr_t")).toBe("ulong");
      expect(parseNativeFridaType("ptrdiff_t")).toBe("long");
    });

    it("should return undefined for an unrecognized fundamental type", () => {
      expect(parseNativeFridaType("SomeStruct")).toBeUndefined();
    });
  });

  describe("pointer types", () => {
    it("should resolve a single-level pointer", () => {
      expect(parseNativeFridaType("char*")).toEqual({ pointee: "char", depth: 1 });
    });

    it("should resolve a multi-level pointer and count its depth", () => {
      expect(parseNativeFridaType("unsigned char**")).toEqual({ pointee: "uchar", depth: 2 });
      expect(parseNativeFridaType("int ***")).toEqual({ pointee: "int", depth: 3 });
    });

    it("should tolerate arbitrary whitespace around the stars", () => {
      expect(parseNativeFridaType(" char ** ")).toEqual({ pointee: "char", depth: 2 });
      expect(parseNativeFridaType("char * *")).toEqual({ pointee: "char", depth: 2 });
    });

    it("should read an array as a pointer", () => {
      expect(parseNativeFridaType("char *[]")).toEqual({ pointee: "char", depth: 2 });
      expect(parseNativeFridaType("int[4]")).toEqual({ pointee: "int", depth: 1 });
    });

    it("should return undefined for a pointer to an unrecognized base type", () => {
      expect(parseNativeFridaType("MyStruct*")).toBeUndefined();
      expect(parseNativeFridaType("FILE*")).toBeUndefined();
    });
  });
});
