import Java from "frida-java-bridge";
import { classConstants, unambiguousConstants } from "./javaConstants";

const names = (constants: Record<string, unknown>) => Object.keys(constants).sort();

describe("classConstants()", () => {
  it("has the static final fields of the type whose name matches the pattern", () => {
    expect(classConstants("javax.crypto.Cipher", "*_MODE", "int")).toEqual({ ENCRYPT_MODE: 1, DECRYPT_MODE: 2, WRAP_MODE: 3, UNWRAP_MODE: 4 });
    expect(names(classConstants("javax.crypto.Cipher", "*_KEY", "int"))).toEqual(["PRIVATE_KEY", "PUBLIC_KEY", "SECRET_KEY"]);
    // `opmode` is a field of each Cipher.
    expect(names(classConstants("javax.crypto.Cipher", "*", "int"))).not.toContain("opmode");
    expect(classConstants("java.lang.Long", "MAX_VALUE", "long")).toEqual({ MAX_VALUE: "9223372036854775807" });
  });

  it("has the constants of every type that is a number, without a type", () => {
    expect(classConstants("java.lang.Integer", "M*_VALUE")).toEqual({ MIN_VALUE: -2147483648, MAX_VALUE: 2147483647 });
    expect(classConstants("java.lang.Byte", "M*_VALUE")).toEqual({ MIN_VALUE: -128, MAX_VALUE: 127 });
    expect(names(classConstants("android.content.Intent", "*")).filter((name) => name.startsWith("ACTION_"))).toEqual([]);
  });

  it("finds a nested class that is written with a dot", () => {
    expect(classConstants("android.os.Build.VERSION_CODES", "N", "int")).toEqual({ N: 24 });
  });

  it("includes constants inherited from superclasses and implemented interfaces", () => {
    expect(classConstants("android.app.Activity", "MODE_PRIVATE", "int")).toEqual({ MODE_PRIVATE: 0 });
    expect(classConstants("android.database.sqlite.SQLiteCursor", "FIELD_TYPE_*", "int")).toEqual({
      FIELD_TYPE_NULL: 0,
      FIELD_TYPE_INTEGER: 1,
      FIELD_TYPE_FLOAT: 2,
      FIELD_TYPE_STRING: 3,
      FIELD_TYPE_BLOB: 4,
    });
  });

  it("lets a constant on a subtype win over a same-named constant on its superclass or interface", () => {
    // Serializable classes and interfaces each declare their own `static final long serialVersionUID`.
    expect(classConstants("java.util.Vector", "serialVersionUID", "long")).toEqual({ serialVersionUID: "-2767605614048989439" });
    expect(classConstants("java.util.Stack", "serialVersionUID", "long")).toEqual({ serialVersionUID: "1224463164541339165" });
    expect(classConstants("java.security.Key", "serialVersionUID", "long")).toEqual({ serialVersionUID: "6603384152749567654" });
    expect(classConstants("javax.crypto.SecretKey", "serialVersionUID", "long")).toEqual({ serialVersionUID: "-4795878709595146952" });
    expect(classConstants("javax.crypto.spec.SecretKeySpec", "serialVersionUID", "long")).toEqual({ serialVersionUID: "6577238317307289933" });
  });

  it("reads the fields of a class only once", () => {
    expect(classConstants("android.view.MotionEvent", "ACTION_*", "int")).toBe(classConstants("android.view.MotionEvent", "ACTION_*", "int"));
  });

  it("finds a class through the class loader of another one", () => {
    const className = "frooky.test.ConstantsHolder";
    const factory = Java.ClassFactory.get(Java.use("java.lang.ClassLoader").getSystemClassLoader());
    factory.cacheDir = `/data/data/${Java.use("android.app.ActivityThread").currentPackageName()}/cache`;
    factory.registerClass({ name: className, fields: { value: "int" } });

    expect(() => classConstants(className, "*", "int")).toThrow(/ClassNotFoundException/);
    expect(() => classConstants(className, "*", "int", className)).toThrow(
      "'frooky.test.ConstantsHolder' has no static final int field matching '*'",
    );
  });

  it("says which fields it didn't find", () => {
    // The ACTION_* constants of an Intent are texts.
    expect(() => classConstants("android.content.Intent", "ACTION_*", "int")).toThrow(
      "'android.content.Intent' has no static final int field matching 'ACTION_*'",
    );
    expect(() => classConstants("com.example.Missing", "FLAG_*", "int", "com.example.Other")).toThrow("Class 'com.example.Missing' not found");
  });
});

describe("unambiguousConstants()", () => {
  it("leaves out the constants that have the same value, and names the first two", () => {
    expect(unambiguousConstants({ ENCRYPT_MODE: 1, DECRYPT_MODE: 2, PUBLIC_KEY: 1, UNWRAP_MODE: 4 })).toEqual({
      constants: { DECRYPT_MODE: 2, UNWRAP_MODE: 4 },
      sameValue: ["ENCRYPT_MODE", "PUBLIC_KEY"],
    });
  });

  it("gives the same constants if each has its own value", () => {
    const constants = { ENCRYPT_MODE: 1, DECRYPT_MODE: 2 };

    expect(unambiguousConstants(constants).constants).toBe(constants);
    expect(unambiguousConstants(constants).sameValue).toBeUndefined();
  });
});
