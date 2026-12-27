import type Java from "frida-java-bridge";
import type { DecodeSettings } from "../../../shared/decoders/framework/decoderTypes";
import { addEntry } from "../../../shared/utils";
import type { JniReturnType } from "../jni";
import { arrayLength, JAVA_STRING, JavaField, JavaMethod, readJavaString, visitArray } from "../jni";
import { handleOf } from "./helpers/javaValues";
import { JavaDecoder } from "./javaDecoder";

const CURSOR = "android.database.sqlite.SQLiteCursor";
const columnsOf = new JavaField(CURSOR, "mColumns");
const queryOf = new JavaField(CURSOR, "mQuery");
const sqlOf = new JavaField("android.database.sqlite.SQLiteProgram", "mSql");
const bindArgsOf = new JavaField("android.database.sqlite.SQLiteProgram", "mBindArgs");
const positionOf = new JavaField<number>("android.database.AbstractCursor", "mPos", "int32");
const windowOf = new JavaField("android.database.AbstractWindowedCursor", "mWindow");

const WINDOW = "android.database.CursorWindow";
const windowMethod = (name: string) => new JavaMethod<number>(WINDOW, name, "()I", "int32");
const [startPosition, numRows] = ["getStartPosition", "getNumRows"].map(windowMethod);
const cellMethod = (name: string, signature: string, type: JniReturnType) => new JavaMethod<any>(WINDOW, name, signature, type, ["int32", "int32"]);
const getType = cellMethod("getType", "(II)I", "int32");
// By the FIELD_TYPE_* constants of android.database.Cursor. 0 is NULL.
const CELLS: Record<number, [type: string, get: JavaMethod<any>]> = {
  1: ["long", cellMethod("getLong", "(II)J", "int64")],
  2: ["double", cellMethod("getDouble", "(II)D", "double")],
  3: [JAVA_STRING, cellMethod("getString", "(II)Ljava/lang/String;", "pointer")],
  4: ["[B", cellMethod("getBlob", "(II)[B", "pointer")],
};

// A SQLiteCursor runs its query with the first read, and moving it can run the query again. So only the rows that the app
// has loaded so far are shown, from the window that holds them.
export class CursorDecoder extends JavaDecoder {
  static override readonly types = [CURSOR];

  decode(cursor: Java.Wrapper, { maxItems }: DecodeSettings) {
    const object = handleOf(cursor);
    const query = queryOf.read(object);
    const window = windowOf.read(object);
    return {
      sql: this.decodeAs(JAVA_STRING, sqlOf.read(query)),
      args: this.decodeAs("[Ljava.lang.Object;", bindArgsOf.read(query)),
      position: positionOf.read(object),
      rows: window.isNull() ? "[not read yet]" : this.rowsOf(window, namesIn(columnsOf.read(object), maxItems), maxItems),
    };
  }

  private rowsOf(window: NativePointer, columns: string[], maxItems: number): unknown[] {
    const first = startPosition.call(window);
    const count = numRows.call(window);
    const cell = (row: number, column: number) => {
      const [type, get] = CELLS[getType.call(window, first + row, column)] ?? [];
      return type && get ? this.decodeAs(type, get.call(window, first + row, column)) : null;
    };
    const rows: unknown[] = Array.from({ length: Math.min(count, maxItems) }, (_, row) => {
      const cells: Record<string, unknown> = {};
      columns.forEach((name, column) => addEntry(cells, name, cell(row, column)));
      return cells;
    });
    return count > maxItems ? [...rows, `[truncated at ${maxItems}]`] : rows;
  }
}

function namesIn(columns: NativePointer, maxItems: number): string[] {
  const names: string[] = [];
  visitArray(columns, 0, Math.min(arrayLength(columns), maxItems), (name) => void names.push(readJavaString(name, Infinity)));
  return names;
}
