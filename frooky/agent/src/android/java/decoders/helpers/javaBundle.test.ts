import Java from "frida-java-bridge";
import { MAX_DEPTH_MARKER } from "../../../../shared/decoders/framework/expansionLimit";
import { DEFAULT_BASE_DECODER_SETTINGS } from "../../../../shared/defaultValues";
import type { DecoderSettings } from "../../../../shared/frookySettings";
import { JavaDecoderResolver } from "../framework/javaDecoderResolver";

function valueOf(type: string, value: unknown, settings: Partial<DecoderSettings> = {}): any {
  const decoder = new JavaDecoderResolver({ type, settings: { ...DEFAULT_BASE_DECODER_SETTINGS, ...settings } }).resolveDecoder();
  return decoder.decode(value).value;
}

const javaBytes = (...bytes: number[]) => Java.array("byte", bytes) as unknown as Java.Wrapper;
const typed = (type: string, value: unknown) => ({ type, value });
const typedString = (value: string) => ({ type: "java.lang.String", value });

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

const Bundle = Java.use("android.os.Bundle");

// As an app gets it from another process: not unpacked yet.
function received(bundle: Java.Wrapper): Java.Wrapper {
  const parcel = Java.use("android.os.Parcel").obtain();
  parcel.writeBundle(bundle);
  parcel.setDataPosition(0);
  return parcel.readBundle();
}

const isPacked = (bundle: Java.Wrapper) => Java.cast(bundle, Java.use("android.os.BaseBundle")).mParcelledData.value !== null;

let parcelableCalls = 0;
let parcelableClass: Java.Wrapper | undefined;
function parcelableOfApp(): Java.Wrapper {
  parcelableClass ??= registerTestClass({
    name: "frooky.test.Parcelable",
    implements: [Java.use("android.os.Parcelable")],
    methods: {
      describeContents: { returnType: "int", argumentTypes: [], implementation: () => 0 },
      writeToParcel: { returnType: "void", argumentTypes: ["android.os.Parcel", "int"], implementation: () => {} },
      getStability: { returnType: "int", argumentTypes: [], implementation: () => 0 },
      toString: { returnType: "java.lang.String", argumentTypes: [], implementation: () => String(++parcelableCalls) },
    },
  });
  return parcelableClass.$new();
}

describe("decoding a Bundle", () => {
  it("shows each entry with its class", () => {
    const bundle = Bundle.$new();
    bundle.putString("text", "hello");
    bundle.putInt("number", 0);
    bundle.putBoolean("flag", false);
    bundle.putLong("id", int64("9223372036854775807"));
    bundle.putByteArray("blob", javaBytes(0, 0x41));
    bundle.putIntArray("scores", Java.array("int", [1, 2]));
    bundle.putStringArray("names", Java.array("java.lang.String", ["a", "b"]));
    bundle.putString("empty", null);

    expect(valueOf("android.os.Bundle", bundle)).toEqual({
      text: typedString("hello"),
      number: typed("java.lang.Integer", 0),
      flag: typed("java.lang.Boolean", false),
      id: typed("java.lang.Long", "9223372036854775807"),
      blob: typed("[B", "0x0041"),
      scores: typed("[I", [1, 2]),
      names: typed("[Ljava.lang.String;", ["a", "b"]),
      empty: typed("null", null),
    });
    expect(valueOf("android.os.Bundle", Bundle.$new())).toEqual({});
  });

  it("keeps the limits, also in a Bundle in the Bundle", () => {
    const inner = Bundle.$new();
    inner.putString("text", "abcdef");
    const bundle = Bundle.$new();
    bundle.putBundle("inner", inner);

    expect(valueOf("android.os.Bundle", bundle, { maxLength: 3 }).inner.value).toEqual({ text: typedString("abc...") });
    expect(valueOf("android.os.Bundle", bundle, { maxDepth: 1 })).toEqual({ inner: typed("android.os.Bundle", MAX_DEPTH_MARKER) });
    inner.putString("other", "b");
    expect(valueOf("android.os.Bundle", inner, { maxItems: 1 })["..."]).toBe("[truncated at 1]");
  });

  it("passes a decoder on to its values, like every map", () => {
    const bundle = Bundle.$new();
    bundle.putString("user", "hi");
    bundle.putInt("age", 42);

    expect(valueOf("android.os.Bundle", bundle, { decoder: "hex" })).toEqual({
      user: typedString("0x6869"),
      age: typed("java.lang.Integer", "0x2a"),
    });
  });

  it("shows a PersistableBundle that is declared as an Object", () => {
    const bundle = Java.use("android.os.PersistableBundle").$new();
    bundle.putString("user", "alice");

    expect(valueOf("java.lang.Object", bundle)).toEqual(typed("android.os.PersistableBundle", { user: typedString("alice") }));
  });

  it("doesn't unpack a Bundle of another process, so that the app can still set its class loader", () => {
    const content = Bundle.$new();
    content.putString("user", "alice");
    content.putInt("age", 42);
    content.putParcelable("item", parcelableOfApp());
    const bundle = received(content);
    expect(isPacked(bundle)).toBe(true);

    const decoded = inAppMethod(() => valueOf("android.os.Bundle", bundle));

    expect(decoded.user).toEqual(typedString("alice"));
    expect(decoded.age).toEqual(typed("java.lang.Integer", 42));
    expect(decoded.item).toBe("[not unpacked yet]");
    expect(inAppMethod(() => valueOf("android.os.Bundle", bundle, { decoder: "hex" })).item).toBe("[not unpacked yet]");
    const cut = inAppMethod(() => valueOf("android.os.Bundle", bundle, { maxItems: 1 }));
    expect([Object.keys(cut).length, cut["..."]]).toEqual([2, "[truncated at 1]"]);
    expect(isPacked(bundle)).toBe(true);
    expect(parcelableCalls).toBe(0);
  });

  it("runs no code of a Serializable of the app in a Bundle of another process", () => {
    let readCalls = 0;
    let decoded: any;
    let bundle: Java.Wrapper;
    // A method of the class decodes the Bundle, so that the nearest class loader on the stack finds the class.
    const Item = registerTestClass({
      name: "frooky.test.SerializableItem",
      implements: [Java.use("java.io.Serializable")],
      methods: {
        readResolve: {
          returnType: "java.lang.Object",
          argumentTypes: [],
          implementation(this: Java.Wrapper) {
            readCalls++;
            return this;
          },
        },
        decode: { returnType: "void", argumentTypes: [], implementation: () => void (decoded = valueOf("android.os.Bundle", bundle)) },
        read: { returnType: "void", argumentTypes: [], implementation: () => void bundle.getSerializable("item") },
      },
    });
    const item = Item.$new();
    const content = Bundle.$new();
    content.putString("user", "alice");
    content.putSerializable("item", item);
    content.putSerializable("created", Java.use("java.util.Date").$new(int64(0)));
    bundle = received(content);

    item.decode();

    expect(readCalls).toBe(0);
    expect(decoded).toEqual({
      user: typedString("alice"),
      item: "[not unpacked yet]",
      created: typed("java.util.Date", "1970-01-01T00:00:00.000Z"),
    });
    item.read();
    expect(readCalls).toBe(1);
  });

  it("shows an entry that the app hasn't read yet as not unpacked", () => {
    const content = Bundle.$new();
    content.putString("user", "alice");
    content.putParcelable("item", parcelableOfApp());
    const bundle = received(content);
    // Unpacks the texts and numbers. Since Android 13, an object is only unpacked when the app reads it.
    bundle.getString("user");

    const decoded = valueOf("android.os.Bundle", bundle);

    expect(decoded.user).toEqual(typedString("alice"));
    if (Number.parseInt(Java.androidVersion) >= 13) expect(decoded.item).toBe("[not unpacked yet]");
  });
});
