import type { SystemConstants } from "../../../decoders/framework/constantNames";
import { CURRENT_PLATFORM } from "../../../platform";
import { canReportErrno, errnoReader } from "./nativeErrno";

const ENOENT = { number: 2, name: "ENOENT", message: "No such file or directory" };
const MINUS_ONE = ptr("0xffffffffffffffff");
const CONSTANTS = { presets: {} as SystemConstants["presets"], errnoNames: { 2: "ENOENT", 12: "ENOMEM", 13: "EACCES" } };
const readerOf = (returnType: string) => errnoReader(returnType, CONSTANTS);

describe("errnoReader()", () => {
  it("reads the errno of a call that returns -1", () => {
    expect(readerOf("int")(ptr("0xffffffff"), 2)).toEqual(ENOENT);
  });

  it("reads no errno for other return values, since errno is only set on an error", () => {
    expect(readerOf("int")(ptr(3), 2)).toBeNull();
    expect(readerOf("int")(ptr(0), 2)).toBeNull();
  });

  it("compares -1 in the size of the return type", () => {
    // an int's upper register bits are undefined, a ssize_t of -1 has all 64 bits set
    expect(readerOf("int")(ptr("0x12345678ffffffff"), 2)).toEqual(ENOENT);
    expect(readerOf("ssize_t")(ptr("0xffffffff"), 2)).toBeNull();
    expect(readerOf("ssize_t")(MINUS_ONE, 2)).toEqual(ENOENT);
  });

  it("reads no errno for types whose value isn't in the return register", () => {
    expect(["float", "double", "void"].map((type) => readerOf(type)(MINUS_ONE, 2))).toEqual([null, null, null]);
    expect(["float", "double", "void", "int", "FILE *"].filter(canReportErrno)).toEqual(["int", "FILE *"]);
  });

  it("reads the errno of a pointer of NULL or MAP_FAILED", () => {
    expect(readerOf("FILE *")(ptr(0), 13)).toEqual({ number: 13, name: "EACCES", message: "Permission denied" });
    // strerror() of bionic and of Darwin
    expect(readerOf("void *")(MINUS_ONE, 12)).toEqual({
      number: 12,
      name: "ENOMEM",
      message: CURRENT_PLATFORM === "android" ? "Out of memory" : "Cannot allocate memory",
    });
    expect(readerOf("char *")(Memory.allocUtf8String("/data"), 2)).toBeNull();
  });

  it("has no name for a number that the platform doesn't have", () => {
    expect(readerOf("int")(MINUS_ONE, 9999)?.name).toBeNull();
    expect(errnoReader("int")(MINUS_ONE, 2)?.name).toBeNull();
  });
});
