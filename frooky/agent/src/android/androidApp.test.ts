import { describeApp } from "./androidApp";

describe("describeApp()", () => {
  it("has the package name, the label and the version of the app", () => {
    const { identifier, name, version, build } = describeApp();
    const cmdline = new Uint8Array(File.readAllBytes("/proc/self/cmdline"));
    expect(identifier).toBe(String.fromCharCode(...cmdline.subarray(0, cmdline.indexOf(0))));
    expect([name, version, build].map((text) => typeof text)).toEqual(["string", "string", "string"]);
    expect(build).toMatch(/^\d+$/);
  });
});
