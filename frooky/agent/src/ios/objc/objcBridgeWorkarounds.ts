import ObjC from "frida-objc-bridge";

// Numbered workarounds for what only frida-objc-bridge (8.0.6) can really solve, as the basis of pull requests.
// Remove each section once upstream has it. Keep each `Issue N` block self-contained (upstream file/function, cause or
// need, and `Upstream PR` where applicable).
// `Gain` is the time with the public functions of the bridge and with the workaround: medians of 7 rounds in a loop, with
// QuickJS, on an iPhone and, in brackets, in the iOS Simulator (iOS 27.3).
// General bugs, which a plain Frida script has too. Everybody profits from their pull requests, so these come first, in this order:
//   - Issue 1: `ObjC.enumerateLoadedClasses()` leaves out classes of the dyld shared cache
// Not bugs, but additions for frooky. The bridge works as designed:
//   - Issue 2: Send a message to an object in less time
//   - Issue 3: Read a type encoding with its names, offsets and unknown types

// Issue 1 (frida-objc-bridge `index.js`: `enumerateLoadedClasses()`, also behind `enumerateLoadedClassesSync()`):
//   Symptom: many classes of Apple's frameworks are missing, although the app has loaded them.
//   Root cause: the bridge looks for the module of a class by the address of its name, `modules.findPath(class_getName(cls))`,
//     and leaves out a class without one. In the dyld shared cache, the names of many classes are in a mapping that all
//     libraries share (`__OBJC_RO`), outside of every module.
//   Workaround: `loadedObjcClassNames()` lists the names of all registered classes without their modules, also those that
//     an app registers at run time, which have no module.
//   Upstream PR: Take the module from `class_getImageName(cls)`, which `ObjC.api` has already.
let cachedState: string | undefined;
let cachedClassNames: string[] = [];

let imageCount: NativeFunction<number, []> | undefined;

// Changes when a library is loaded, also if as many classes have been disposed as it adds.
export function classListState(): string {
  imageCount ??= new NativeFunction(Module.getGlobalExportByName("_dyld_image_count"), "uint32", []);
  return `${ObjC.api.objc_getClassList(NULL, 0)}:${imageCount()}`;
}

export function loadedObjcClassNames(): readonly string[] {
  const api = ObjC.api;
  const state = classListState();
  if (state === cachedState) return cachedClassNames;

  const count: number = api.objc_getClassList(NULL, 0);
  const buffer = Memory.alloc(count * Process.pointerSize);
  const actual = api.objc_getClassList(buffer, count) as number;
  const filled = Math.min(count, actual);
  const names: string[] = new Array(filled);
  for (let i = 0; i < filled; i++) {
    const cls = buffer.add(i * Process.pointerSize).readPointer();
    names[i] = api.class_getName(cls).readUtf8String()!;
  }
  if (actual === count) {
    cachedState = state;
    cachedClassNames = names;
  }
  return names;
}

// Issue 2, no bug (frida-objc-bridge `index.js`: `ObjCObject`):
//   Need: read a value with a few messages, e.g. `length` and `UTF8String`, in every recorded call.
//   Today: each `ObjC.Object` keeps the methods that it has looked up for itself (`cachedMethods`), so a new one looks them up
//     again, which takes ~40 us. A hook gets a new object in every call.
//   Workaround: `objcMessages` sends the messages with one `NativeFunction` of `objc_msgSend()` each.
//   Gain, for reading
//     an `NSNumber`: 37.9 us -> 0.3 us, 130x (40.5 us -> 0.5 us, 88x)
//     an `NSString` of 16 characters: 46.9 us -> 0.7 us, 69x (61.9 us -> 1.0 us, 59x)
//     an `NSDictionary` of 10 strings: 1,084 us -> 21.4 us, 51x (1,398 us -> 32.8 us, 43x)
//   Upstream PR: Keep the methods per class, not per object.
type MessageArg = NativePointer | number;
type Message<R> = (receiver: NativePointer, first?: MessageArg, second?: MessageArg) => R;

function message<R>(selectorName: string, returnType: NativeFunctionReturnType, argTypes: NativeFunctionArgumentType[] = []): Message<R> {
  let send: ((...args: (MessageArg | undefined)[]) => R) | undefined;
  let selector: NativePointer;
  // Without `...args`, which takes QuickJS longer than the message itself.
  return (receiver, first, second) => {
    if (send === undefined) {
      selector = ObjC.selector(selectorName);
      send = new NativeFunction(Module.getGlobalExportByName("objc_msgSend"), returnType, ["pointer", "pointer", ...argTypes]) as unknown as (
        ...args: (MessageArg | undefined)[]
      ) => R;
    }
    if (argTypes.length === 0) return send(receiver, selector);
    return argTypes.length === 1 ? send(receiver, selector, first) : send(receiver, selector, first, second);
  };
}

export const objcMessages = {
  length: message<UInt64>("length", "size_t"),
  count: message<UInt64>("count", "size_t"),
  description: message<NativePointer>("description", "pointer"),
  utf8String: message<NativePointer>("UTF8String", "pointer"),
  substringToIndex: message<NativePointer>("substringToIndex:", "pointer", ["size_t"]),
  dataUsingEncoding: message<NativePointer>("dataUsingEncoding:allowLossyConversion:", "pointer", ["size_t", "bool"]),
  bytes: message<NativePointer>("bytes", "pointer"),
  objCType: message<NativePointer>("objCType", "pointer"),
  boolValue: message<number>("boolValue", "bool"),
  doubleValue: message<number>("doubleValue", "double"),
  longLongValue: message<Int64>("longLongValue", "int64"),
  unsignedLongLongValue: message<UInt64>("unsignedLongLongValue", "uint64"),
  stringValue: message<NativePointer>("stringValue", "pointer"),
  absoluteString: message<NativePointer>("absoluteString", "pointer"),
  name: message<NativePointer>("name", "pointer"),
  reason: message<NativePointer>("reason", "pointer"),
  timeIntervalSinceReferenceDate: message<number>("timeIntervalSinceReferenceDate", "double"),
  objectAtIndex: message<NativePointer>("objectAtIndex:", "pointer", ["size_t"]),
  objectForKey: message<NativePointer>("objectForKey:", "pointer", ["pointer"]),
  objectEnumerator: message<NativePointer>("objectEnumerator", "pointer"),
  keyEnumerator: message<NativePointer>("keyEnumerator", "pointer"),
  nextObject: message<NativePointer>("nextObject", "pointer"),
  respondsToSelector: message<number>("respondsToSelector:", "bool", ["pointer"]),
};

// Issue 3, no bug (frida-objc-bridge `index.js`: `parseSignature()`, `parseType()`):
//   Need: the names of classes, pointees, structs and fields and the offsets of the fields, to decode values, and to know which
//     types are a union or a bit field, to leave such a method alone.
//   Today: the parser of the bridge is private, and what it gives (`argumentTypes`, `returnType`) is what a call needs: only the
//     types of Frida, with a guess for a union or a bit field.
//   Workaround: a parser of frooky's own.
//   Upstream PR: Export the parser, and add the names and offsets to what it returns.
// https://developer.apple.com/library/archive/documentation/Cocoa/Conceptual/ObjCRuntimeGuide/Articles/ocrtTypeEncodings.html
const TYPE_QUALIFIERS = new Set(["r", "n", "N", "o", "O", "R", "V", "A"]);

const CLOSING: Record<string, string> = { "{": "}", "(": ")", "[": "]" };

const PRIMITIVE_NAMES: Record<string, string> = {
  c: "char",
  i: "int",
  s: "short",
  l: "long",
  q: "long long",
  C: "unsigned char",
  I: "unsigned int",
  S: "unsigned short",
  L: "unsigned long",
  Q: "unsigned long long",
  f: "float",
  d: "double",
  // C bool on arm64; signed char ('c') on other architectures.
  B: "BOOL",
  v: "void",
  "*": "char *",
  "@": "id",
  "#": "Class",
  ":": "SEL",
};

export type ObjcCallTypes = {
  returnType: NativeFunctionReturnType;
  argTypes: NativeFunctionArgumentType[];
};

type ScalarLayout = { kind: "scalar"; type: string; fridaType: string; size: number; align: number };
export type StructLayout = { kind: "struct"; name: string; size: number; align: number; fields: StructField[] };
type ArrayLayout = { kind: "array"; size: number; align: number; element: ValueLayout; count: number };
export type ValueLayout = ScalarLayout | StructLayout | ArrayLayout;
type StructField = { name?: string; offset: number; layout: ValueLayout };

export type ObjcMethodSignature = {
  returnType: string;
  argTypes: string[];
  // Only of a method with a struct by value: the types to call it with, undefined if Frida can't pass on one of them.
  structCallTypes?: ObjcCallTypes;
  // The structs by value that frooky knows the layout of.
  structLayouts?: { args: (StructLayout | undefined)[]; returns?: StructLayout };
};

// The C type, Frida type and size. Integers of 64 bits are pointers for Frida, so that each value is a number or a
// NativePointer. `l` has 32 bits also on arm64.
const SCALARS: Record<string, [type: string, fridaType: string, size: number]> = {
  c: ["char", "int8", 1],
  C: ["unsigned char", "uint8", 1],
  B: ["BOOL", "uint8", 1],
  s: ["short", "int16", 2],
  S: ["unsigned short", "uint16", 2],
  i: ["int", "int32", 4],
  I: ["unsigned int", "uint32", 4],
  l: ["int", "int32", 4],
  L: ["unsigned int", "uint32", 4],
  q: ["long long", "pointer", 8],
  Q: ["unsigned long long", "pointer", 8],
  f: ["float", "float", 4],
  d: ["double", "double", 8],
};

function readType(encoding: string, pos: number): [type: string, next: number] {
  while (pos < encoding.length && TYPE_QUALIFIERS.has(encoding[pos])) pos++;

  const typeStart = pos;
  const c = encoding[pos++];
  if (c === undefined) throw new Error(`Unexpected end of type encoding '${encoding}'.`);

  if (c === "@") {
    if (encoding[pos] === "?") {
      pos++;
    } else if (encoding[pos] === '"') {
      pos = encoding.indexOf('"', pos + 1) + 1;
      if (pos === 0) throw new Error(`Unterminated class name in type encoding '${encoding}'.`);
    }
  } else if (c === "^") {
    [, pos] = readType(encoding, pos);
  } else if (c in CLOSING) {
    const open = c;
    const close = CLOSING[c];
    let depth = 1;
    while (depth > 0) {
      if (pos >= encoding.length) throw new Error(`Unbalanced '${open}' in type encoding '${encoding}'.`);
      if (encoding[pos] === open) depth++;
      else if (encoding[pos] === close) depth--;
      pos++;
    }
  } else if (c === "b") {
    while (/\d/.test(encoding[pos] ?? "")) pos++;
  }

  const type = encoding.slice(typeStart, pos);
  // Skip stack frame offset digits.
  while (/\d/.test(encoding[pos] ?? "")) pos++;
  return [type, pos];
}

export function objcTypeNameFromEncoding(encoding: string): string {
  const c = encoding[0];
  if (c === "@" && encoding[1] === "?") return "block";
  if (c === "@" && encoding[1] === '"') return encoding[2] === "<" ? `id${encoding.slice(2, -1)}` : `${encoding.slice(2, -1)} *`;
  if (c === "^") {
    const pointee = objcTypeNameFromEncoding(encoding.slice(1));
    return pointee in POINTEE_NAMES ? `${pointee} *` : pointee.endsWith("*") ? `${pointee}*` : "void *";
  }
  if (c === "{") return `struct ${/^\{([^=}]*)/.exec(encoding)?.[1] || "?"}`;
  if (c === "(") return `union ${/^\(([^=)]*)/.exec(encoding)?.[1] || "?"}`;
  if (c === "[") return "array";
  if (c === "b") return "bitfield";
  return PRIMITIVE_NAMES[c] ?? "unknown";
}

const POINTEE_NAMES: Record<string, true> = Object.fromEntries(
  Object.values(PRIMITIVE_NAMES)
    .filter((name) => !["block", "SEL", "Class", "char *"].includes(name))
    .map((name) => [name, true]),
);

const alignUp = (offset: number, align: number) => Math.ceil(offset / align) * align;

// undefined for a type whose place in a call the encoding doesn't tell: a union, a bit field, a vector (an empty struct),
// and a C++ class, which is passed by address if it has a copy constructor or a destructor.
export function layoutFromEncoding(encoding: string): ValueLayout | undefined {
  const c = encoding[0];
  if (c === "{") {
    const fieldsStart = encoding.indexOf("=") + 1;
    if (fieldsStart === 0 || /[<:]/.test(encoding.slice(0, fieldsStart))) return undefined;
    const fields = fieldsFromEncoding(encoding, fieldsStart);
    if (!fields?.length) return undefined;
    const align = Math.max(...fields.map(({ layout }) => layout.align));
    const last = fields[fields.length - 1];
    return { kind: "struct", name: encoding.slice(1, fieldsStart - 1), size: alignUp(last.offset + last.layout.size, align), align, fields };
  }
  if (c === "[") {
    const digits = /^\[(\d+)/.exec(encoding)?.[1] ?? "0";
    const count = Number(digits);
    const element = fieldsFromEncoding(encoding, 1 + digits.length)?.[0]?.layout;
    return element && count > 0 ? { kind: "array", size: count * element.size, align: element.align, element, count } : undefined;
  }
  if (c in SCALARS) {
    const [type, fridaType, size] = SCALARS[c];
    return { kind: "scalar", type, fridaType, size, align: size };
  }
  return "*@#:^".includes(c) ? { kind: "scalar", type: objcTypeNameFromEncoding(encoding), fridaType: "pointer", size: 8, align: 8 } : undefined;
}

function fieldsFromEncoding(encoding: string, start: number): StructField[] | undefined {
  const fields: StructField[] = [];
  let name: string | undefined;
  let end = 0;
  for (let pos = start; pos < encoding.length - 1;) {
    if (encoding[pos] === '"') {
      const nameEnd = encoding.indexOf('"', pos + 1);
      name = encoding.slice(pos + 1, nameEnd);
      pos = nameEnd + 1;
      continue;
    }
    const [type, next] = readType(encoding, pos);
    const layout = layoutFromEncoding(type);
    if (layout === undefined) return undefined;
    const offset = alignUp(end, layout.align);
    fields.push({ ...(name && { name }), offset, layout });
    end = offset + layout.size;
    name = undefined;
    pos = next;
  }
  return fields;
}

export function fridaTypeOf(layout: ValueLayout): NativeFunctionArgumentType {
  if (layout.kind === "scalar") return layout.fridaType as NativeFunctionArgumentType;
  const types =
    layout.kind === "struct" ? layout.fields.map((field) => fridaTypeOf(field.layout)) : new Array(layout.count).fill(fridaTypeOf(layout.element));
  return types;
}

// An app can register a method with any encoding, and the type of Frida has an entry for every value in a struct.
const MAX_STRUCT_SIZE = 64 * 1024;

// As layoutFromEncoding(), for what a method takes or returns.
export function layoutOfValue(encoding: string): ValueLayout | undefined {
  const layout = layoutFromEncoding(encoding);
  return layout && layout.size <= MAX_STRUCT_SIZE ? layout : undefined;
}

const PASSED_BY_VALUE = /^[{([b]/;

export function parseObjcMethodEncoding(encoding: string): ObjcMethodSignature {
  const types: string[] = [];
  let pos = 0;
  while (pos < encoding.length) {
    const [type, next] = readType(encoding, pos);
    types.push(type);
    pos = next;
  }
  if (types.length < 3) {
    throw new Error(`Type encoding '${encoding}' does not describe a method.`);
  }
  const [returnEncoding, , , ...argEncodings] = types;
  const signature = { returnType: objcTypeNameFromEncoding(returnEncoding), argTypes: argEncodings.map(objcTypeNameFromEncoding) };
  if (!types.some((type) => PASSED_BY_VALUE.test(type))) return signature;

  // C passes an array as a pointer to it, so one by value is nothing a call can have.
  const layoutOf = (type: string) => (type[0] === "[" ? undefined : layoutOfValue(type));
  const structOf = (layout: ValueLayout | undefined) => (layout?.kind === "struct" ? layout : undefined);
  const args = argEncodings.map(layoutOf);
  const returns = layoutOf(returnEncoding);
  const returnType = returnEncoding === "v" ? "void" : returns && fridaTypeOf(returns);
  return {
    ...signature,
    structLayouts: { args: args.map(structOf), returns: structOf(returns) },
    ...(returnType !== undefined &&
      !args.includes(undefined) && {
        structCallTypes: { returnType: returnType as NativeFunctionReturnType, argTypes: args.map((layout) => fridaTypeOf(layout!)) },
      }),
  };
}

// Writes a struct that Frida gives as the nested array of its fields back into memory.
export function writeStruct(layout: StructLayout, value: unknown[]): NativePointer {
  const memory = Memory.alloc(layout.size);
  const write = (field: ValueLayout, fieldValue: unknown, address: NativePointer): void => {
    if (field.kind === "struct") field.fields.forEach((inner, i) => write(inner.layout, (fieldValue as unknown[])[i], address.add(inner.offset)));
    else if (field.kind === "array") {
      for (let i = 0; i < field.count; i++) write(field.element, (fieldValue as unknown[])[i], address.add(i * field.element.size));
    } else if (field.fridaType === "pointer") address.writePointer(fieldValue as NativePointer);
    else if (field.fridaType === "double") address.writeDouble(fieldValue as number);
    else if (field.fridaType === "float") address.writeFloat(fieldValue as number);
    else if (field.size === 4) address.writeU32((fieldValue as number) >>> 0);
    else if (field.size === 2) address.writeU16((fieldValue as number) & 0xffff);
    else address.writeU8((fieldValue as number) & 0xff);
  };
  write(layout, value, memory);
  return memory;
}

// Of a method, `v` if it returns nothing.
export const returnEncodingOf = (methodEncoding: string): string => readType(methodEncoding, 0)[0];
