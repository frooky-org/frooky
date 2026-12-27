import { cppException } from "./cppException";

const exported = (name: string): NativePointer => {
  const address = Module.findGlobalExportByName(name) ?? Process.findModuleByName("libc++.so")?.findExportByName(name);
  if (!address) throw new Error(`no module exports ${name}`);
  return address;
};

describe("cppException()", () => {
  it("has the class of a std::exception and what it says", () => {
    const thrown = Memory.alloc(64);
    const construct = new NativeFunction(exported("_ZNSt11logic_errorC2EPKc"), "void", ["pointer", "pointer"]);
    construct(thrown, Memory.allocUtf8String("too long"));

    expect(cppException(thrown, exported("_ZTISt11logic_error"))).toEqual({ type: "std::logic_error", value: "too long" });
    expect(cppException(thrown, exported("_ZTISt12length_error"))).toEqual({ type: "std::length_error", value: "too long" });
  });

  it("has only the type of any other value, as frooky doesn't know its text", () => {
    expect(cppException(Memory.alloc(8), exported("_ZTIi"))).toEqual({ type: "int" });
    expect(cppException(Memory.alloc(8), exported("_ZTIPKc"))).toEqual({ type: "char const*" });
  });
});
