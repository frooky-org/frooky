import Java from "frida-java-bridge";
import { cached, cachedByObject } from "../../../../shared/cache";
import { exactInteger } from "../../../../shared/utils";
import { logTypeName } from "../../../../shared/logTypeName";
import { compileNamePattern } from "../../../../shared/namePattern";
import { classObjectOf } from "../../javaBridgeWorkarounds";
import { classFactoryOf, useDeclaredClass } from "../../javaClassFactories";
import { classHierarchy } from "./javaAppCode";

type Constants = Record<string, unknown>;

// java.lang.reflect.Modifier.STATIC | java.lang.reflect.Modifier.FINAL.
const STATIC_FINAL = 0x0008 | 0x0010;

const FIELD_READERS: Record<string, (field: Java.Wrapper) => unknown> = {
  int: (field) => field.getInt(null),
  short: (field) => field.getShort(null),
  byte: (field) => field.getByte(null),
  char: (field) => field.getChar(null),
  boolean: (field) => field.getBoolean(null),
  float: (field) => field.getFloat(null),
  double: (field) => field.getDouble(null),
  long: (field) => exactInteger(field.getLong(null)),
};

// Several class loaders can have a class of one name, so the one of the hooked class comes first.
function* factoriesFor(hookedClass: Java.Wrapper): Generator<Java.ClassFactory> {
  yield classFactoryOf(classObjectOf(hookedClass).getClassLoader());
  yield Java.classFactory;
  // That of a plugin also has the classes of the app.
  for (const loader of Java.enumerateClassLoadersSync()) {
    try {
      loader.loadClass(hookedClass.$className);
    } catch {
      continue;
    }
    yield classFactoryOf(loader);
  }
}

// To list the class loaders takes long.
const classesFor = cachedByObject((hookedClass: Java.Wrapper) =>
  cached((className) => {
    for (const factory of factoriesFor(hookedClass)) {
      try {
        return useDeclaredClass(factory, className);
      } catch {}
    }
    const hooked = logTypeName(hookedClass.$className);
    throw new Error(`Class '${logTypeName(className)}' not found, neither in the default class loader nor in one that has '${hooked}'`);
  }),
);

// The class that a hook file names in a hook of another class.
export const classOfConstants = (className: string, hookedClass?: Java.Wrapper): Java.Wrapper =>
  hookedClass ? classesFor(hookedClass)(className) : useDeclaredClass(Java.classFactory, className);

type Selection = { pattern: string; type?: string };

const constantsOf = cachedByObject((javaClass: Java.Wrapper) =>
  cached(({ pattern, type }: Selection) => readConstants(javaClass, pattern, type), { keyOf: ({ pattern, type }) => `${pattern}#${type}` }),
);

// Those of every type that frooky can read, if there is no `type`.
export function classConstants(javaClass: Java.Wrapper, pattern: string, type?: string): Constants {
  const constants = constantsOf(javaClass)({ pattern, type });
  if (Object.keys(constants).length === 0) {
    throw new Error(
      `'${logTypeName(javaClass.$className)}' has no static final ${type === undefined ? "" : `${logTypeName(type)} `}field matching '${pattern}'`,
    );
  }
  return constants;
}

function readConstants(javaClass: Java.Wrapper, pattern: string, type?: string): Constants {
  if (type !== undefined && !Object.hasOwn(FIELD_READERS, type)) return {};
  const names = compileNamePattern(pattern);
  const constants: Constants = {};
  for (const cls of classHierarchy(javaClass)) {
    for (const field of cls.getDeclaredFields()) {
      const name: string = field.getName();
      if (Object.hasOwn(constants, name) || !names.test(name) || (field.getModifiers() & STATIC_FINAL) !== STATIC_FINAL) {
        continue;
      }
      const fieldType: string = field.getType().getName();
      if (type === undefined ? !Object.hasOwn(FIELD_READERS, fieldType) : fieldType !== type) continue;
      field.setAccessible(true);
      constants[name] = FIELD_READERS[fieldType](field);
    }
  }
  return constants;
}
