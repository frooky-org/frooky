import Java from "frida-java-bridge";
import { dexClassNames, identityHashCode, inLocalFrame, JavaMethod, readJavaString, RuntimeClassName, visitArray, visitElements } from "./jni";

const asObject = (value: Java.Wrapper): Java.Wrapper => Java.cast(value, Java.use("java.lang.Object"));
const arrayOf = (elementClass: Java.Wrapper): Java.Wrapper => Java.use("java.lang.reflect.Array").newInstance(elementClass, 1);

describe("identityHashCode()", () => {
  it("returns what System.identityHashCode() does", () => {
    const System = Java.use("java.lang.System");
    for (const object of [Java.use("java.lang.Object").$new(), Java.use("java.math.BigInteger").$new("42")]) {
      expect(identityHashCode(object.$h)).toBe(System.identityHashCode(object));
    }
  });
});

describe("visitElements() and visitArray()", () => {
  // The references of the elements are freed in groups of 32.
  it("give each element once and in its order, also of long lists", () => {
    const toArray = new JavaMethod("java.util.ArrayList", "toArray", "()[Ljava/lang/Object;");
    const names = (count: number) => Array.from({ length: count }, (_, i) => `element ${i}`);

    for (const size of [0, 1, 31, 32, 33, 64, 100]) {
      const list = Java.use("java.util.ArrayList").$new();
      for (const name of names(size)) list.add(Java.use("java.lang.String").$new(name));
      for (const limit of [1, 32, 33, 100, Infinity]) {
        const visited: string[] = [];
        const hasMore = visitElements(list.$h, limit, (element) => visited.push(readJavaString(element, Infinity)));
        expect([size, limit, visited, hasMore]).toEqual([size, limit, names(Math.min(size, limit)), size > limit]);
      }
      const visited: string[] = [];
      inLocalFrame(() => visitArray(toArray.call(list.$h), 0, size, (element) => visited.push(readJavaString(element, Infinity))));
      expect(visited).toEqual(names(size));
    }
  });
});

describe("readJavaString()", () => {
  const javaString = (text: string) =>
    Java.use("java.lang.String").$new(
      Java.array(
        "char",
        [...Array(text.length).keys()].map((i) => text[i]),
      ),
    );
  const read = (text: string, limit: number) => readJavaString(javaString(text).$h, limit);

  it("reads a string up to its limit whole", () => {
    for (const text of ["", "a", "frooky-secret-42", "Grüezi 世界 😀", "a\0b\0", "a\ud83db", "\ude00\0\ud83d", "x".repeat(5000)]) {
      expect(read(text, 5000)).toBe(text);
      expect(read(text, text.length)).toBe(text);
    }
  });

  it("reads more than the limit of a longer string, but not all of it", () => {
    const text = read("x".repeat(5000), 10);
    expect(text.length).toBeGreaterThan(10);
    expect(text.length).toBeLessThan(13);
  });

  it("doesn't cut a surrogate pair", () => {
    const text = "ab😀cd😀ef";
    for (let limit = 0; limit <= text.length; limit++) {
      const start = read(text, limit);
      expect(text.startsWith(start)).toBe(true);
      expect(start.length).toBeGreaterThanOrEqual(Math.min(limit + 1, text.length));
      expect(encodeURIComponent(start)).toBeDefined();
    }
  });
});

describe("dexClassNames()", () => {
  it("returns the names that DexFile.getClassNameList() does", () => {
    const dexFileClass = Java.use("dalvik.system.DexFile");
    const apk = Java.use("android.app.ActivityThread").currentApplication().getPackageCodePath();
    const cookie = dexFileClass.$new(apk).mCookie.value;

    const names = dexClassNames(dexFileClass, cookie);

    expect(names.length).toBeGreaterThan(100);
    expect(names).toEqual(Array.from(dexFileClass.getClassNameList(cookie)));
  });
});

describe("RuntimeClassName", () => {
  it("names objects of changing classes, and arrays", () => {
    const runtimeClassName = new RuntimeClassName();
    const text = asObject(Java.use("java.lang.String").$new("text"));
    const list = asObject(Java.use("java.util.ArrayList").$new());
    const array = arrayOf(text.getClass());

    const names = [text, text, list, text, list, list, array, array].map((value) => runtimeClassName.of(value.$h));

    expect(names).toEqual([
      "java.lang.String",
      "java.lang.String",
      "java.util.ArrayList",
      "java.lang.String",
      "java.util.ArrayList",
      "java.util.ArrayList",
      "[Ljava.lang.String;",
      "[Ljava.lang.String;",
    ]);
  });

  it("asks for the name of a class once, as long as not many others come in between", () => {
    const asked: string[] = [];
    const runtimeClassName = new RuntimeClassName((className) => {
      asked.push(className);
      return className;
    });
    const names = ["ArrayList", "HashMap", "HashSet", "LinkedList", "Random", "TreeMap", "TreeSet", "Vector", "Stack"].map(
      (name) => `java.util.${name}`,
    );
    const objects = names.map((name) => asObject(Java.use(name).$new()));
    const read = (from: number, to?: number) => objects.slice(from, to).map((object) => runtimeClassName.of(object.$h));

    expect([...read(0, 8), ...read(0, 8)]).toEqual([...names.slice(0, 8), ...names.slice(0, 8)]);
    expect(asked).toEqual(names.slice(0, 8));

    // The ninth takes the place of the first.
    read(8);
    read(0, 1);
    expect(asked).toEqual([...names, names[0]]);
  });

  it("names objects of two classes with the same name, from two class loaders", () => {
    const apk = Java.use("android.app.ActivityThread").currentApplication().getPackageCodePath();
    const load = () => Java.use("dalvik.system.PathClassLoader").$new(apk, null).loadClass("kotlin.Unit");
    const [first, second] = [arrayOf(load()), arrayOf(load())];
    const runtimeClassName = new RuntimeClassName();
    const name = "[Lkotlin.Unit;";

    expect(first.getClass().equals(second.getClass())).toBe(false);
    expect([first, second, first, second].map((value) => runtimeClassName.of(value.$h))).toEqual([name, name, name, name]);
  });
});

describe("JavaMethod", () => {
  it("throws the exception of the method and works again after it", () => {
    const iterator = Java.use("java.util.ArrayList").$new().iterator();
    const next = new JavaMethod("java.util.Iterator", "next", "()Ljava/lang/Object;");
    const hasNext = new JavaMethod<number>("java.util.Iterator", "hasNext", "()Z", "uint8");

    expect(() => inLocalFrame(() => next.call(iterator.$h))).toThrow("NoSuchElementException");
    expect(hasNext.call(iterator.$h)).toBe(0);
  });
});
