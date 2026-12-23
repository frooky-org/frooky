type ElementReader = { size: number; read: (elements: NativePointer, count: number) => unknown[] };

const reader = (size: number, read: (bytes: ArrayBuffer) => unknown[]): ElementReader => ({
  size,
  read: (elements, count) => read(elements.readByteArray(count * size)!),
});

const READERS: Record<string, ElementReader> = {
  boolean: reader(1, (bytes) => Array.from(new Uint8Array(bytes), (value) => value !== 0)),
  byte: reader(1, (bytes) => Array.from(new Int8Array(bytes))),
  char: reader(2, (bytes) => Array.from(new Uint16Array(bytes), (code) => String.fromCharCode(code))),
  short: reader(2, (bytes) => Array.from(new Int16Array(bytes))),
  int: reader(4, (bytes) => Array.from(new Int32Array(bytes))),
  long: { size: 8, read: (elements, count) => Array.from({ length: count }, (_, i) => elements.add(i * 8).readS64()) },
  float: reader(4, (bytes) => Array.from(new Float32Array(bytes))),
  double: reader(8, (bytes) => Array.from(new Float64Array(bytes))),
};

// Reads all elements with one JNI call, as each element of the wrapper takes one of its own.
export function decodePrimitiveArray(array: any, elementType: string, count: number, start = 0): unknown[] {
  if (count === 0) return [];
  if (typeof array.withElements !== "function") return Array.from({ length: count }, (_, i) => array[start + i]);
  const { size, read } = READERS[elementType];
  return array.withElements((elements: NativePointer) => read(elements.add(start * size), count));
}
