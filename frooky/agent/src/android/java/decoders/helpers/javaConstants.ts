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
  int: (field) => field.getInt(null),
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

// Those of every type that frooky can read, if there is no `type`.
export function classConstants(className: string, pattern: string, type?: string, visibleTo?: string): Constants {
  const key = `${className}#${pattern}#${type}`;
  let constants = cache.get(key);
  if (!constants) cache.set(key, (constants = readConstants(useClassVisibleTo(className, visibleTo), pattern, type)));
  if (Object.keys(constants).length === 0) {
    throw new Error(
      `'${logTypeName(className)}' has no static final ${type === undefined ? "" : `${logTypeName(type)} `}field matching '${pattern}'`,
    );
  }
  return constants;
}

// Without the constants that share their value with another one, and the first two of these.
export function unambiguousConstants(constants: Constants): { constants: Constants; sameValue?: [string, string] } {
  const namesOf = new Map<unknown, string[]>();
  for (const [name, value] of Object.entries(constants)) {
    const names = namesOf.get(value);
    if (names) names.push(name);
    else namesOf.set(value, [name]);
  }
  const shared = [...namesOf.values()].find((names) => names.length > 1);
  if (!shared) return { constants };
  return {
    constants: Object.fromEntries(Object.entries(constants).filter(([, value]) => namesOf.get(value)!.length === 1)),
    sameValue: [shared[0], shared[1]],
  };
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
