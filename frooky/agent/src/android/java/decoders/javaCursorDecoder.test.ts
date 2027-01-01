import Java from "frida-java-bridge";
import { DEFAULT_BASE_DECODER_SETTINGS } from "../../../shared/defaultValues";
import type { DecoderSettings } from "../../../shared/frookySettings";
import { JavaDecoderResolver } from "./framework/javaDecoderResolver";

function valueOf(type: string, value: unknown, settings: Partial<DecoderSettings> = {}): any {
  const decoder = new JavaDecoderResolver({ type, settings: { ...DEFAULT_BASE_DECODER_SETTINGS, ...settings } }).resolveDecoder();
  return decoder.decode(value).value;
}

const javaBytes = (...bytes: number[]) => Java.array("byte", bytes) as unknown as Java.Wrapper;

// Java.registerClass() writes a file, for which an app needs a folder of its own, and it changes the class loader.
function registerTestClass(spec: Java.ClassSpec): Java.Wrapper {
  const { loader } = Java.classFactory;
  Java.classFactory.cacheDir = `/data/data/${Java.use("android.app.ActivityThread").currentPackageName()}/cache`;
  const testClass = Java.registerClass(spec);
  (Java.classFactory as { loader: Java.Wrapper | null }).loader = loader;
  return testClass;
}

// In a method of the app, for which Android hides the private fields of its classes from reflection.
function inAppMethod<T>(run: () => T): T {
  let result: T | undefined;
  const implementation = () => void (result = run());
  const Caller = registerTestClass({
    name: `frooky.test.Caller${Date.now()}`,
    methods: { run: { returnType: "void", argumentTypes: [], implementation } },
  });
  Caller.$new().run();
  return result!;
}

describe("decoding a SQLiteCursor", () => {
  let database: Java.Wrapper;
  beforeAll(() => {
    database = Java.use("android.database.sqlite.SQLiteDatabase").create(null);
    database.execSQL("CREATE TABLE users (id INTEGER, name TEXT, score REAL, picture BLOB)");
    const objects = Java.array("java.lang.Object", [
      (Java.use("java.lang.Integer") as any).valueOf(1),
      Java.use("java.lang.String").$new("alice"),
      (Java.use("java.lang.Double") as any).valueOf(1.5),
      javaBytes(0, 1),
    ]);
    database.execSQL("INSERT INTO users VALUES (?, ?, ?, ?)", objects);
    database.execSQL("INSERT INTO users (id) VALUES (2)");
  });
  afterAll(() => database.close());

  const query = (sql: string, ...args: string[]) => database.rawQuery(sql, Java.array("java.lang.String", args));

  it("shows the query, and the rows only once the app has loaded them", () => {
    const cursor = query("SELECT id, name FROM users WHERE id < ?", "9");

    expect(inAppMethod(() => valueOf("android.database.Cursor", cursor).value)).toEqual({
      sql: "SELECT id, name FROM users WHERE id < ?",
      args: [{ type: "java.lang.String", value: "9" }],
      position: -1,
      rows: "[not read yet]",
    });

    cursor.moveToFirst();
    expect(valueOf("android.database.Cursor", cursor).value).toMatchObject({
      position: 0,
      rows: [
        { id: 1, name: "alice" },
        { id: 2, name: null },
      ],
    });
    cursor.close();
  });

  it("shows each kind of column and doesn't move the cursor", () => {
    const cursor = query("SELECT * FROM users");
    cursor.moveToNext();

    expect(valueOf("android.database.Cursor", cursor).value.rows[0]).toEqual({ id: 1, name: "alice", score: 1.5, picture: "0x0001" });
    expect(cursor.getPosition()).toBe(0);
    expect(cursor.moveToNext()).toBe(true);
    expect(cursor.moveToNext()).toBe(false);
    cursor.close();
  });

  it("shows the rows that are loaded now if the app has gone far", () => {
    const cursor = query(
      "WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers LIMIT 500) SELECT n, zeroblob(20000) AS data FROM numbers",
    );
    cursor.moveToPosition(400);
    const first = Java.cast(cursor, Java.use("android.database.sqlite.SQLiteCursor")).getWindow().getStartPosition();

    expect(first).toBeGreaterThan(0);
    const { rows } = valueOf("android.database.Cursor", cursor, { maxItems: 2, maxLength: 1 }).value;
    expect(rows.slice(0, 2)).toEqual([first + 1, first + 2].map((n) => ({ n, data: "0x00..." })));
    cursor.close();
  });

  it("keeps the limits", () => {
    const cursor = query("SELECT id, name FROM users");
    cursor.moveToFirst();

    expect(valueOf("android.database.Cursor", cursor, { maxItems: 1, maxLength: 2 }).value.rows).toEqual([{ id: 1 }, "[truncated at 1]"]);
    expect(valueOf("android.database.Cursor", cursor, { maxLength: 2 }).value.rows[0]).toEqual({ id: 1, name: "al..." });
    expect(valueOf("android.database.Cursor", cursor, { maxDepth: 2 }).value.rows).toEqual(["[max depth reached]", "[max depth reached]"]);
    expect(valueOf("android.database.Cursor", cursor, { maxDepth: 1 }).value.rows).toBe("[max depth reached]");
    cursor.close();
    expect(valueOf("android.database.Cursor", cursor).value.rows).toBe("[not read yet]");
  });
});
