import type { Settings, Value } from "../../../shared/decoders/codeDecoder";
import { addEntry } from "../../../shared/utils";
import type { JniReturnType } from "../jni";
import { JAVA_STRING, JavaMethod } from "../jni";

const WINDOW = "android.database.CursorWindow";
const cellMethod = (name: string, signature: string, type: JniReturnType) => new JavaMethod<any>(WINDOW, name, signature, type, ["int32", "int32"]);
const getType = cellMethod("getType", "(II)I", "int32");
// By the FIELD_TYPE_* constants of android.database.Cursor. 0 is NULL.
const CELLS: Record<number, [type: string, get: JavaMethod<any>]> = {
  1: ["long", cellMethod("getLong", "(II)J", "int64")],
  2: ["double", cellMethod("getDouble", "(II)D", "double")],
  3: [JAVA_STRING, cellMethod("getString", "(II)Ljava/lang/String;", "pointer")],
  4: ["[B", cellMethod("getBlob", "(II)[B", "pointer")],
};

function rowsOf(window: Value, columns: string[], maxItems: number): unknown[] {
  const { handle } = window;
  const first = window.call("getStartPosition");
  const count = window.call("getNumRows");
  const cell = (row: number, column: number) => {
    const [type, get] = CELLS[getType.call(handle, first + row, column)] ?? [];
    return type && get ? window.wrap(type, get.call(handle, first + row, column)) : null;
  };
  const rows: unknown[] = Array.from({ length: Math.min(count, maxItems) }, (_, row) => {
    const cells: Record<string, unknown> = {};
    columns.forEach((name, column) => addEntry(cells, name, cell(row, column)));
    return cells;
  });
  return count > maxItems ? [...rows, `[truncated at ${maxItems}]`] : rows;
}

// A SQLiteCursor runs its query with the first read, and moving it can run the query again. So only the rows that the app
// has loaded so far are shown, from the window that holds them.
export function decode(cursor: Value, { maxItems }: Settings) {
  const query = cursor.field("mQuery");
  const window = cursor.field("mWindow");
  const columnsOf = (names: Value) => names.items((name: Value) => name.allText()).slice(0, maxItems) as string[];
  return {
    sql: query.field("mSql"),
    args: query.field("mBindArgs"),
    position: cursor.field("mPos"),
    rows: window ? rowsOf(window, columnsOf(cursor.field("mColumns")), maxItems) : "[not read yet]",
  };
}
