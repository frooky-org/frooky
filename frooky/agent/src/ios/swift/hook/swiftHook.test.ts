import ObjC from "frida-objc-bridge";
import { describeThrown } from "./swiftHook";

describe("describeThrown()", () => {
  const nsError = (domain: string): NativePointer => {
    const text = ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String(domain));
    return ObjC.classes.NSError.errorWithDomain_code_userInfo_(text, 5, NULL).handle;
  };
  const inX21 = (x21: NativePointer) => ({ context: { x21 } }) as unknown as InvocationContext;

  it("splits an NSError into its domain and the rest of its description", () => {
    for (const domain of ["com.example", "a Code=b", "a\nb"]) {
      expect(describeThrown(inX21(nsError(domain)), undefined, {}, "x21")).toEqual({ type: domain, value: 'Code=5 "(null)"' });
    }
  });

  it("names the error of a typed throw by its type, not by what x21 has", () => {
    const thrownTypeName = "MyApp.(SaveError in _0123456789ABCDEF0123456789ABCDEF)";

    expect(describeThrown(inX21(ptr(1)), { code: 7 }, { thrownTypeName }, "x21")).toEqual({ type: "MyApp.SaveError", value: '{"code":7}' });
  });
});
