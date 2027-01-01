import type Java from "frida-java-bridge";
import { lazy } from "../../../../shared/cache";
import { Placeholder } from "../../../../shared/decoders/framework/decoderTypes";
import type { ValueReaders } from "../../../../shared/decoders/framework/valueConverter";
import { borrowAs } from "../../javaBridgeWorkarounds";
import { inLocalFrame, JavaField, JavaMethod, readJavaString, RuntimeClassName, visitElements, visitEntries } from "../../jni";
import { handleOf, useJavaClass } from "./javaValues";

type Entries = NonNullable<ValueReaders<any>["map"]>;

const NOT_UNPACKED = new Placeholder("[not unpacked yet]");
const LAZY_VALUE = "android.os.Parcel$LazyValue";

const packed = new JavaField("android.os.BaseBundle", "mParcelledData");
const unpacked = new JavaField("android.os.BaseBundle", "mMap");
const keySet = new JavaMethod("android.os.BaseBundle", "keySet", "()Ljava/util/Set;");
const get = new JavaMethod("android.os.BaseBundle", "get", "(Ljava/lang/String;)Ljava/lang/Object;", "pointer", ["pointer"]);

const [classOfBundle, classOfEntry] = [new RuntimeClassName(), new RuntimeClassName()];

// Not cut at `maxLength`, as it is a name.
const nameOf = (key: NativePointer): string => (key.isNull() ? "null" : readJavaString(key, Infinity));

const unpackedEntries: Entries = (value, limit, visit) => {
  const map = unpacked.read(handleOf(value));
  if (map.isNull()) return false;
  return visitEntries(map, limit, (key, entry) => {
    visit(nameOf(key), !entry.isNull() && classOfEntry.of(entry) === LAZY_VALUE ? NOT_UNPACKED : entry);
  });
};

const bootClassLoader = lazy((): Java.Wrapper => useJavaClass("android.os.BaseBundle").class.getClassLoader());

// The first read of a received Bundle unpacks it with the class loader that it has at that time, and the app could no longer
// set another one. So a copy is read, without the classes of the app, as unpacking them runs their code. It needs a class loader
// for that: without one, Android finds the class of a Serializable through the nearest method of the app on the stack.
const entriesOfCopy: Entries = (value, limit, visit) => {
  const type = classOfBundle.of(handleOf(value));
  const Bundle = useJavaClass(type);
  const copy = Bundle.$new.overload(type).call(Bundle, borrowAs(handleOf(value), Bundle));
  try {
    copy.setClassLoader?.(bootClassLoader());
    return inLocalFrame(() =>
      visitElements(keySet.call(copy.$h), limit, (key) => {
        let entry: NativePointer | Placeholder = NOT_UNPACKED;
        try {
          entry = get.call(copy.$h, key);
        } catch {
          // Its class is one of the app.
        }
        visit(nameOf(key), entry);
      }),
    );
  } finally {
    copy.$dispose();
  }
};

export const bundleEntries: Entries = (value, limit, visit) =>
  (packed.read(handleOf(value)).isNull() ? unpackedEntries : entriesOfCopy)(value, limit, visit);
