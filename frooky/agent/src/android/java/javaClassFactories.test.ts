import Java from "frida-java-bridge";
import { classFactoryOf } from "./javaClassFactories";

describe("classFactoryOf()", () => {
  const appLoader = () => Java.use("android.app.ActivityThread").currentApplication().getClassLoader() as Java.Wrapper;

  it("retains a class loader only the first time, also a parent of the app's one", () => {
    const bootLoader = () => Java.use("java.lang.ClassLoader").getSystemClassLoader().getParent() as Java.Wrapper;
    const factories = [classFactoryOf(appLoader()), classFactoryOf(bootLoader())];
    const retainSpy = spyOn(Java, "retain");
    try {
      expect(classFactoryOf(appLoader())).toBe(factories[0]);
      expect(classFactoryOf(bootLoader())).toBe(factories[1]);
      expect(retainSpy).not.toHaveBeenCalled();
    } finally {
      retainSpy.mockRestore();
    }
  });

  it("gives the default factory for a class without a class loader", () => {
    expect(classFactoryOf(null)).toBe(Java.classFactory);
  });
});
