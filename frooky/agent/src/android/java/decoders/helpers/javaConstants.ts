import { exactInteger } from "../../../../shared/utils";
import Java from "frida-java-bridge";
import { logTypeName } from "../../../../shared/logTypeName";
import { compileNamePattern } from "../../../../shared/namePattern";
import { classFactoryOf, useDeclaredClass } from "../../javaClassFactories";
import { classHierarchy } from "./javaAppCode";

type Constants = Record<string, unknown>;

// java.lang.reflect.Modifier.STATIC | java.lang.reflect.Modifier.FINAL.
const STATIC_FINAL = 0x0008 | 0x0010;

const FIELD_READERS: Record<string, (field: Java.Wrapper) => unknown> = {
  int: (field) => field.getInt(null) >>> 0,
  short: (field) => field.getShort(null),
  byte: (field) => field.getByte(null),
  char: (field) => field.getChar(null),
  boolean: (field) => field.getBoolean(null),
  float: (field) => field.getFloat(null),
  double: (field) => field.getDouble(null),
  long: (field) => exactInteger(field.getLong(null)),
};

function useClassVisibleTo(className: string, visibleTo?: string): Java.Wrapper {
  try {
    return useDeclaredClass(Java.classFactory, className);
  } catch (e) {
    if (!visibleTo) throw e;
  }
  for (const loader of Java.enumerateClassLoadersSync()) {
    try {
      loader.loadClass(visibleTo);
      return useDeclaredClass(classFactoryOf(loader), className);
    } catch {}
  }
  throw new Error(`Class '${logTypeName(className)}' not found, neither in the default class loader nor in the one of '${logTypeName(visibleTo)}'`);
}

const cache = new Map<string, Constants>();

export function classConstants(className: string, pattern: string, type: string, visibleTo?: string): Constants {
  const key = `${className}#${pattern}#${type}`;
  let constants = cache.get(key);
  if (!constants) cache.set(key, (constants = readConstants(useClassVisibleTo(className, visibleTo), pattern, type)));
  if (Object.keys(constants).length === 0) {
    throw new Error(`'${logTypeName(className)}' has no static final ${logTypeName(type)} field matching '${pattern}'`);
  }
  return constants;
}

function readConstants(javaClass: Java.Wrapper, pattern: string, type: string): Constants {
  const read = FIELD_READERS[type];
  if (!read) return {};
  const names = compileNamePattern(pattern);
  const constants: Constants = {};
  for (const cls of classHierarchy(javaClass)) {
    for (const field of cls.getDeclaredFields()) {
      const name: string = field.getName();
      if (
        Object.hasOwn(constants, name) ||
        !names.test(name) ||
        (field.getModifiers() & STATIC_FINAL) !== STATIC_FINAL ||
        field.getType().getName() !== type
      ) {
        continue;
      }
      field.setAccessible(true);
      constants[name] = read(field);
    }
  }
  return constants;
}
