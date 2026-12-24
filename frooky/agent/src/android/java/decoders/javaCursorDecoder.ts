import type { DecoderFactory } from "../../../shared/decoders/decoderTypes";
import { elementDecoder } from "../../../shared/decoders/elementsDecoder";
import { addEntry } from "../../../shared/utils";
import { arrayLength, JAVA_STRING, JavaField, JavaMethod, readJavaString, visitArray } from "../jni";
import { handleOf } from "./helpers/javaValues";

const CURSOR = "android.database.sqlite.SQLiteCursor";
const columnsOf = new JavaField(CURSOR, "mColumns");
const queryOf = new JavaField(CURSOR, "mQuery");
const sqlOf = new JavaField("android.database.sqlite.SQLiteProgram", "mSql");
const bindArgsOf = new JavaField("android.database.sqlite.SQLiteProgram", "mBindArgs");
const positionOf = new JavaField<number>("android.database.AbstractCursor", "mPos", "int32");
const windowOf = new JavaField("android.database.AbstractWindowedCursor", "mWindow");

const WINDOW = "android.database.CursorWindow";
const getStartPosition = new JavaMethod<number>(WINDOW, "getStartPosition", "()I", "int32");
const getNumRows = new JavaMethod<number>(WINDOW, "getNumRows", "()I", "int32");
const getType = new JavaMethod<number>(WINDOW, "getType", "(II)I", "int32", ["int32", "int32"]);
// By the FIELD_TYPE_* constants of android.database.Cursor. 0 is NULL.
const CELLS: Record<number, [type: string, get: JavaMethod<any>]> = {
  1: ["long", new JavaMethod<Int64>(WINDOW, "getLong", "(II)J", "int64", ["int32", "int32"])],
  2: ["double", new JavaMethod<number>(WINDOW, "getDouble", "(II)D", "double", ["int32", "int32"])],
  3: [JAVA_STRING, new JavaMethod(WINDOW, "getString", "(II)Ljava/lang/String;", "pointer", ["int32", "int32"])],
  4: ["[B", new JavaMethod(WINDOW, "getBlob", "(II)[B", "pointer", ["int32", "int32"])],
};

function columnNames(cursor: NativePointer, maxItems: number): string[] {
  const names: string[] = [];
  const array = columnsOf.read(cursor);
  visitArray(array, 0, Math.min(arrayLength(array), maxItems), (name) => names.push(readJavaString(name, Infinity)));
  return names;
}

// A SQLiteCursor runs its query with the first read, and moving it can run the query again. So only the rows that the app
// has loaded so far are shown, from the window that holds them.
export const cursor: DecoderFactory = (context) => {
  const { maxItems } = context.settings;
  const decode = elementDecoder(context);
  const rowsOf = (window: NativePointer, columns: string[]) => {
    const first = getStartPosition.call(window);
    const count = getNumRows.call(window);
    const cell = (row: number, column: number) => {
      const [type, get] = CELLS[getType.call(window, first + row, column)] ?? [];
      return get ? decode(get.call(window, first + row, column), type) : null;
    };
    const rows: unknown[] = Array.from({ length: Math.min(count, maxItems) }, (_, row) => {
      const cells: Record<string, unknown> = {};
      columns.forEach((name, column) => addEntry(cells, name, cell(row, column)));
      return cells;
    });
    return count > maxItems ? [...rows, `[truncated at ${maxItems}]`] : rows;
  };
  return (value) => {
    const cursor = handleOf(value);
    const query = queryOf.read(cursor);
    const window = windowOf.read(cursor);
    return {
      sql: decode(sqlOf.read(query), JAVA_STRING),
      args: decode(bindArgsOf.read(query), "[Ljava.lang.Object;"),
      position: positionOf.read(cursor),
      rows: window.isNull() ? "[not read yet]" : rowsOf(window, columnNames(cursor, maxItems)),
    };
  };
};
