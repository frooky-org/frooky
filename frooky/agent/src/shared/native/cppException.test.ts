import { cppExceptionText } from "./cppException";

const exported = (name: string): NativePointer => {
  const address = Module.findGlobalExportByName(name) ?? Process.findModuleByName("libc++.so")?.findExportByName(name);
  if (!address) throw new Error(`no module exports ${name}`);
  return address;
};

describe("cppExceptionText()", () => {
  it("has the class of a std::exception and what it says", () => {
    const thrown = Memory.alloc(64);
    const construct = new NativeFunction(exported("_ZNSt11logic_errorC2EPKc"), "void", ["pointer", "pointer"]);
    construct(thrown, Memory.allocUtf8String("too long"));

    expect(cppExceptionText(thrown, exported("_ZTISt11logic_error"))).toBe("std::logic_error: too long");
    expect(cppExceptionText(thrown, exported("_ZTISt12length_error"))).toBe("std::length_error: too long");
  });

  it("has only the type of any other value, as frooky doesn't know its text", () => {
    expect(cppExceptionText(Memory.alloc(8), exported("_ZTIi"))).toBe("int");
    expect(cppExceptionText(Memory.alloc(8), exported("_ZTIPKc"))).toBe("char const*");
  });
});
