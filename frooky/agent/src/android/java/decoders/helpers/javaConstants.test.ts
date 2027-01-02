import Java from "frida-java-bridge";
import { classConstants, classOfConstants, unmatchedNames } from "./javaConstants";

const constantsOf = (className: string, pattern: string | string[], type?: string, hookedClass?: Java.Wrapper) =>
  classConstants(classOfConstants(className, hookedClass), pattern, type);
const names = (constants: Record<string, unknown>) => Object.keys(constants).sort();

describe("classConstants()", () => {
  it("has the static final fields of the type whose name matches the pattern", () => {
    expect(constantsOf("javax.crypto.Cipher", "*_MODE", "int")).toEqual({ ENCRYPT_MODE: 1, DECRYPT_MODE: 2, WRAP_MODE: 3, UNWRAP_MODE: 4 });
    expect(names(constantsOf("javax.crypto.Cipher", "*_KEY", "int"))).toEqual(["PRIVATE_KEY", "PUBLIC_KEY", "SECRET_KEY"]);
    // `opmode` is a field of each Cipher.
    expect(names(constantsOf("javax.crypto.Cipher", "*", "int"))).not.toContain("opmode");
    // `sNextAccessibilityViewId` is static, but not final.
    const ofView = names(constantsOf("android.view.View", "*", "int"));
    expect(["NO_ID", "sNextAccessibilityViewId"].map((name) => ofView.includes(name))).toEqual([true, false]);
    expect(constantsOf("java.lang.Long", "MAX_VALUE", "long")).toEqual({ MAX_VALUE: "9223372036854775807" });
  });

  it("has the constants of every type that is a number, without a type", () => {
    expect(constantsOf("java.lang.Integer", "M*_VALUE")).toEqual({ MIN_VALUE: -2147483648, MAX_VALUE: 2147483647 });
    expect(constantsOf("java.lang.Byte", "M*_VALUE")).toEqual({ MIN_VALUE: -128, MAX_VALUE: 127 });
    expect(names(constantsOf("android.content.Intent", "*")).filter((name) => name.startsWith("ACTION_"))).toEqual([]);
  });

  it("finds a nested class that is written with a dot", () => {
    expect(constantsOf("android.os.Build.VERSION_CODES", "N", "int")).toEqual({ N: 24 });
  });

  it("includes constants inherited from superclasses and implemented interfaces", () => {
    expect(constantsOf("android.app.Activity", "MODE_PRIVATE", "int")).toEqual({ MODE_PRIVATE: 0 });
    expect(constantsOf("android.database.sqlite.SQLiteCursor", "FIELD_TYPE_*", "int")).toEqual({
      FIELD_TYPE_NULL: 0,
      FIELD_TYPE_INTEGER: 1,
      FIELD_TYPE_FLOAT: 2,
      FIELD_TYPE_STRING: 3,
      FIELD_TYPE_BLOB: 4,
    });
  });

  it("lets a constant on a subtype win over a same-named constant on its superclass or interface", () => {
    // Serializable classes and interfaces each declare their own `static final long serialVersionUID`.
    expect(constantsOf("java.util.Vector", "serialVersionUID", "long")).toEqual({ serialVersionUID: "-2767605614048989439" });
    expect(constantsOf("java.util.Stack", "serialVersionUID", "long")).toEqual({ serialVersionUID: "1224463164541339165" });
    expect(constantsOf("java.security.Key", "serialVersionUID", "long")).toEqual({ serialVersionUID: "6603384152749567654" });
    expect(constantsOf("javax.crypto.SecretKey", "serialVersionUID", "long")).toEqual({ serialVersionUID: "-4795878709595146952" });
    expect(constantsOf("javax.crypto.spec.SecretKeySpec", "serialVersionUID", "long")).toEqual({ serialVersionUID: "6577238317307289933" });
  });

  it("reads the fields of a class only once", () => {
    expect(constantsOf("android.view.MotionEvent", "ACTION_*", "int")).toBe(constantsOf("android.view.MotionEvent", "ACTION_*", "int"));
  });

  it("reads the fields only once for the same names in another order, and again for others", () => {
    const ofMotionEvent = (names: string | string[]) => constantsOf("android.view.MotionEvent", names, "int");
    const both = ofMotionEvent(["ACTION_UP", "ACTION_DOWN"]);

    expect(both).toEqual({ ACTION_DOWN: 0, ACTION_UP: 1 });
    expect(ofMotionEvent(["ACTION_DOWN", "ACTION_UP", "ACTION_DOWN"])).toBe(both);
    expect(ofMotionEvent(["ACTION_UP"])).toBe(ofMotionEvent("ACTION_UP"));
    expect(ofMotionEvent(["ACTION_UP"])).toEqual({ ACTION_UP: 1 });
  });

  it("finds a class through the class loader of another one", () => {
    const className = "frooky.test.ConstantsHolder";
    const factory = Java.ClassFactory.get(Java.use("java.lang.ClassLoader").getSystemClassLoader());
    factory.cacheDir = `/data/data/${Java.use("android.app.ActivityThread").currentPackageName()}/cache`;
    factory.registerClass({ name: className, fields: { value: "int" } });

    expect(() => constantsOf(className, "*", "int")).toThrow(/ClassNotFoundException/);
    // Of the class that is hooked, or of a plugin that also knows it.
    for (const hookedClass of [factory.use(className), Java.use("java.lang.String")]) {
      expect(() => constantsOf(className, "*", "int", hookedClass)).toThrow(
        "'frooky.test.ConstantsHolder' has no static final int field matching '*'",
      );
    }
  });

  it("says which fields it didn't find", () => {
    // The ACTION_* constants of an Intent are texts.
    expect(() => constantsOf("android.content.Intent", "ACTION_*", "int")).toThrow(
      "'android.content.Intent' has no static final int field matching 'ACTION_*'",
    );
    expect(() => constantsOf("android.content.Intent", ["ACTION_*", "NO_*"])).toThrow(
      "'android.content.Intent' has no static final field matching 'ACTION_*' or 'NO_*'",
    );
    expect(() => constantsOf("com.example.Missing", "FLAG_*", "int", Java.use("java.lang.String"))).toThrow("Class 'com.example.Missing' not found");
  });
});

describe("unmatchedNames()", () => {
  it("has the names and patterns that match none of the constants", () => {
    const constants = { ENCRYPT_MODE: 1, SECRET_KEY: 3 };

    expect(unmatchedNames(["*_MODE", "ENCRYPT_MODE", "DECRYPT_MODE", "*_FLAG"], constants)).toEqual(["DECRYPT_MODE", "*_FLAG"]);
    expect(unmatchedNames("*_KEY", constants)).toEqual([]);
  });
});
