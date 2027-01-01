import Java from "frida-java-bridge";
import { decoderParts } from "../../../../shared/decoders/framework/decoderChoice";
import { decodeWithItemBudget, MAX_DEPTH_MARKER, MAX_ITEMS_PER_VALUE_MARKER } from "../../../../shared/decoders/framework/expansionLimit";
import type { MemberChoice, MembersOptions } from "../../../../shared/decoders/framework/memberChoice";
import { DEFAULT_BASE_DECODER_SETTINGS } from "../../../../shared/defaultValues";
import type { DecoderSettings } from "../../../../shared/frookySettings";
import { toJavaTypeName } from "../../../../shared/input/inputJavaNames";
import { logger } from "../../../../shared/logger";
import { useDeclaredClass } from "../../javaClassFactories";
import { JavaDecoderResolver } from "./javaDecoderResolver";
import { javaFields, javaMethods } from "../helpers/javaMembers";
import { javaIdentityHashCode } from "../helpers/javaValues";
import { JAVA_REGISTRY } from "./javaRegistry";

function valueOf(type: string, value: unknown, settings: Partial<DecoderSettings> = {}): any {
  const decoder = new JavaDecoderResolver({ type, settings: { ...DEFAULT_BASE_DECODER_SETTINGS, ...settings } }).resolveDecoder();
  return decoder.decode(value).value;
}

const javaBytes = (...bytes: number[]) => Java.array("byte", bytes) as unknown as Java.Wrapper;
const javaString = (text: string): Java.Wrapper => Java.use("java.lang.String").$new(text);
const typed = (type: string, value: unknown) => ({ type, value });
const typedString = (value: string) => ({ type: "java.lang.String", value });
const integer = (value: number) => (Java.use("java.lang.Integer") as any).valueOf(value);

function javaList(...elements: unknown[]): Java.Wrapper {
  const list = Java.use("java.util.ArrayList").$new();
  for (const element of elements) list.add(element);
  return list;
}

function javaMap(entries: [unknown, unknown][], type = "java.util.LinkedHashMap"): Java.Wrapper {
  const map = Java.use(type).$new();
  for (const [key, value] of entries) map.put(key, value);
  return map;
}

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

// EC certificate for tests, signed by a self-signed one with the subject "/CN=frooky CA", and created with:
// openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj "/CN=frooky.test/O=frooky" \
//   -CA ca.pem -CAkey ca.key -set_serial 0x1a2b3c -days 3650 -addext "subjectAltName=DNS:frooky.test,IP:10.0.0.1"
const TEST_CERTIFICATE_DER_BASE64 =
  "MIIBnTCCAUOgAwIBAgIDGis8MAoGCCqGSM49BAMCMBQxEjAQBgNVBAMMCWZyb29reSBDQTAeFw0yNzAxMDExOTQ4MDRaFw0zNjEyMjkxOTQ4MDRaMCcxFDASBgNVBAMMC2Zyb29reS50ZXN0MQ8wDQYDVQQKDAZmcm9va3kwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAASxA5fw8PP5aVQ6yHa98tJbDnP26LZTrzb2K3vVctVFhQvEmUUDrfnEe1Oun6vzprl65vYuso0E44X4na4fzL1co3EwbzAdBgNVHQ4EFgQUYKiy2E8HH9UWOnCZyygyVCPZ01EwHwYDVR0jBBgwFoAUfi+iYupymOH2VAsBG8p6QKem8fgwDwYDVR0TAQH/BAUwAwEB/zAcBgNVHREEFTATggtmcm9va3kudGVzdIcECgAAATAKBggqhkjOPQQDAgNIADBFAiEAtg8PGbKsNbHkGS3Rw68FqfuMlxeTe5XESVZDr8kRSGwCIDNG6QdHedZLi0ZNc6fm1OZwwMEXjONRHw62f01WVxRc";

const TEST_CERTIFICATE_SHA256 = "a7f7150a6ce3b8364a8e46e582e1d856d601c30ea515dfeb416f3ab83c3e6b84";

function testCertificateDer(): Java.Wrapper {
  return Java.use("android.util.Base64").decode(TEST_CERTIFICATE_DER_BASE64, 0);
}

function testCertificate(): Java.Wrapper {
  const factory = Java.use("java.security.cert.CertificateFactory").getInstance("X.509");
  return factory.generateCertificate(Java.use("java.io.ByteArrayInputStream").$new(testCertificateDer()));
}

const KEY_BYTES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];
const aesKey = () => Java.use("javax.crypto.spec.SecretKeySpec").$new(javaBytes(...KEY_BYTES), "AES");
const strings = (...values: string[]) => Java.array("java.lang.String", values);

function keyPair(): Java.Wrapper {
  const generator = Java.use("java.security.KeyPairGenerator").getInstance("EC");
  generator.initialize(256);
  return generator.generateKeyPair();
}

describe("the classes that frooky knows", () => {
  it("exist and have the members that are named, if this version of Android has the class", () => {
    const missing: string[] = [];
    const names: [name: string, className: string][] = [];
    inAppMethod(() => {
      for (const [name, { decoder }] of Object.entries(JAVA_REGISTRY)) {
        let className: string;
        try {
          className = useDeclaredClass(Java.classFactory, name).$className;
        } catch {
          continue;
        }
        names.push([name, toJavaTypeName(className)]);
        const options = decoder && decoderParts(decoder).options;
        const { fields = [], call = [] } = (typeof options === "object" ? options : {}) as MembersOptions;
        for (const [members, choices] of [
          [javaFields(className), fields],
          [javaMethods(className), call],
        ] as const) {
          const names = (choices as readonly MemberChoice[])
            .map((choice) => (typeof choice === "string" ? choice : choice[0]))
            .filter((choice) => !choice.includes("*"));
          missing.push(...names.filter((member) => !members.some((found) => found.name === member)).map((member) => `${name}.${member}`));
        }
      }
    });

    expect(missing).toEqual([]);
    expect(names.length).toBeGreaterThan(60);
    expect(names.filter(([name, className]) => name !== className)).toEqual([]);
  });

  it("are decoded in a method of the app too, where Android hides their private fields from reflection", () => {
    const clip = Java.use("android.content.ClipData").newPlainText(javaString("label"), javaString("text"));

    const decoded = inAppMethod(() => valueOf("android.content.ClipData", clip));

    expect(decoded.description).toEqual({ label: typedString("label"), mimeTypes: [typedString("text/plain")] });
    expect(decoded.items).toEqual([typed("android.content.ClipData$Item", { text: typedString("text") })]);
  });
});

describe("cryptography", () => {
  it("shows a key with its bytes as hex, also if they look like text", () => {
    const key = Java.use("javax.crypto.spec.SecretKeySpec").$new(javaBytes(0x68, 0x69), "AES");

    expect(valueOf("java.security.Key", key).value).toEqual({ algorithm: "AES", format: "RAW", encoded: "0x6869" });
    expect(valueOf("javax.crypto.spec.SecretKeySpec", aesKey(), { maxLength: 4 }).encoded).toBe("0x01020304...");
    const { publicKey, privateKey } = {
      publicKey: valueOf("java.security.KeyPair", keyPair()).public,
      privateKey: valueOf("java.security.KeyPair", keyPair()).private,
    };
    expect(publicKey.value).toMatchObject({ algorithm: "EC", format: "X.509" });
    expect(privateKey.value.format).toBe("PKCS#8");
    expect(publicKey.value.encoded).toMatch(/^0x30/);
  });

  it("shows the parameters of a spec", () => {
    const password = Java.array("char", ["p", "w"]);
    const pbe = Java.use("javax.crypto.spec.PBEKeySpec").$new(password, javaBytes(10, 11), 1000, 256);
    const gcm = Java.use("javax.crypto.spec.GCMParameterSpec").$new(128, javaBytes(0x68, 0x69));
    const n = (value: number) => Java.use("java.math.BigInteger").$new(String(value));
    const rsa = Java.use("java.security.spec.RSAPrivateCrtKeySpec").$new(n(3233), n(17), n(413), n(61), n(53), n(53), n(49), n(38));

    expect(valueOf("java.security.spec.KeySpec", pbe).value).toEqual({ password: "pw", salt: "0x0a0b", iterationCount: 1000, keyLength: 256 });
    expect(valueOf("javax.crypto.spec.GCMParameterSpec", gcm)).toEqual({ IV: "0x6869", TLen: 128 });
    // getModulus() is declared by the superclass RSAPrivateKeySpec.
    expect(valueOf("java.security.spec.RSAPrivateCrtKeySpec", rsa)).toMatchObject({ modulus: "3233", publicExponent: "17" });
  });

  it("shows a KeyGenParameterSpec, with null for a getter that throws", () => {
    const builder = Java.use("android.security.keystore.KeyGenParameterSpec$Builder").$new("test-alias", 3);
    const spec = builder.setKeySize(256).setBlockModes(strings("GCM")).build();

    expect(valueOf("java.security.spec.AlgorithmParameterSpec", spec).value).toMatchObject({
      keystoreAlias: "test-alias",
      keySize: 256,
      purposes: ["PURPOSE_DECRYPT", "PURPOSE_ENCRYPT"],
      blockModes: ["GCM"],
      digests: null,
      digestsSpecified: false,
    });
  });

  it("shows a cipher before and after init(), without choosing its provider", () => {
    const Cipher = Java.use("javax.crypto.Cipher");
    const cipher = Cipher.getInstance("AES/GCM/NoPadding");

    expect(valueOf("javax.crypto.Cipher", cipher)).toEqual({
      algorithm: "AES/GCM/NoPadding",
      initialized: false,
      opmode: "UNINITIALIZED",
    });
    // A chosen provider would stay and could reject a later key, e.g. of the Android Keystore.
    expect(Java.cast(cipher, Cipher).provider.value).toBeNull();

    const iv = Java.use("javax.crypto.spec.GCMParameterSpec").$new(128, javaBytes(0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11));
    cipher.init(1, aesKey(), iv);
    const decoded = valueOf("javax.crypto.Cipher", cipher);
    expect(decoded).toMatchObject({ initialized: true, opmode: "ENCRYPT_MODE" });
    expect(typeof decoded.provider).toBe("string");
    expect(decoded.spi.value).toEqual({ iv: "0x000102030405060708090a0b", blockSize: 16 });
    cipher.init(2, aesKey(), iv);
    expect(valueOf("javax.crypto.Cipher", cipher).opmode).toBe("DECRYPT_MODE");
  });

  it("shows a Mac, a Signature and a MessageDigest, without choosing their provider", () => {
    const Mac = Java.use("javax.crypto.Mac");
    const Signature = Java.use("java.security.Signature");
    const mac = Mac.getInstance("HmacSHA256");
    const signature = Signature.getInstance("SHA256withECDSA");

    expect(valueOf("javax.crypto.Mac", mac)).toEqual({ algorithm: "HmacSHA256", initialized: false });
    expect(Java.cast(mac, Mac).provider.value).toBeNull();
    expect(valueOf("java.security.Signature", signature).value).toEqual({ algorithm: "SHA256withECDSA", state: "UNINITIALIZED" });
    expect(Java.cast(signature, Signature).provider.value).toBeNull();

    mac.init(Java.use("javax.crypto.spec.SecretKeySpec").$new(javaBytes(1, 2, 3), "HmacSHA256"));
    signature.initSign(keyPair().getPrivate());
    expect(valueOf("javax.crypto.Mac", mac).spi.value).toEqual({ macLength: 32 });
    expect(valueOf("java.security.Signature", signature).value.state).toBe("SIGN");
    signature.initVerify(keyPair().getPublic());
    expect(valueOf("java.security.Signature", signature).value.state).toBe("VERIFY");
    const digest = valueOf("java.security.MessageDigest", Java.use("java.security.MessageDigest").getInstance("SHA-256")).value;
    expect(digest.algorithm).toBe("SHA-256");
    expect(typeof digest.provider).toBe("string");
  });

  it("shows a certificate, also that of the signature of an app", () => {
    const decoded = valueOf("java.security.cert.Certificate", testCertificate()).value;

    expect(decoded).toMatchObject({
      subject: "O=frooky, CN=frooky.test",
      issuer: "CN=frooky CA",
      serialNumber: "0x1a2b3c",
      notBefore: "2027-01-01T19:48:04.000Z",
      signatureAlgorithm: "SHA256withECDSA",
      sha256: TEST_CERTIFICATE_SHA256,
    });
    expect(decoded.publicKey.value.algorithm).toBe("EC");
    expect(JSON.stringify(decoded.subjectAlternativeNames)).toContain('"frooky.test"');
    const Signature = Java.use("android.content.pm.Signature");
    expect(valueOf("android.content.pm.Signature", Signature.$new(testCertificateDer())).certificate.sha256).toBe(TEST_CERTIFICATE_SHA256);
    // One that isn't a certificate is shown as its bytes.
    expect(valueOf("android.content.pm.Signature", Signature.$new("abcd"))).toEqual({ certificate: "0xabcd" });
  });
});

describe("Android", () => {
  const Intent = Java.use("android.content.Intent");
  const application = () => Java.use("android.app.ActivityThread").currentApplication();

  it("shows an Intent with the names of its flags and its extras, also one of a subclass", () => {
    const intent = Intent.$new("android.intent.action.VIEW", Java.use("android.net.Uri").parse("https://example.com/path"));
    intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK.value | Intent.FLAG_ACTIVITY_SINGLE_TOP.value);
    intent.setComponent(Java.use("android.content.ComponentName").$new("com.example", "com.example.Main"));
    intent.addCategory("android.intent.category.DEFAULT");
    intent.putExtra("greeting", "hello");

    const decoded = valueOf("android.content.Intent", intent);

    expect(Object.keys(decoded)).toEqual(["action", "data", "extras", "flags", "component", "categories"]);
    expect(decoded).toMatchObject({
      action: "android.intent.action.VIEW",
      extras: { greeting: typedString("hello") },
      component: "ComponentInfo{com.example/com.example.Main}",
    });
    expect(decoded.data.value).toBe("https://example.com/path");
    expect(new Set(decoded.flags)).toEqual(new Set(["FLAG_ACTIVITY_NEW_TASK", "FLAG_ACTIVITY_SINGLE_TOP"]));
    expect(decoded.categories).toEqual([typedString("android.intent.category.DEFAULT")]);
    const labeled = Java.use("android.content.pm.LabeledIntent").$new(Intent.$new("android.intent.action.SEND"), "com.example", 0, 0);
    expect(valueOf("android.content.Intent", labeled).value).toEqual({ action: "android.intent.action.SEND", flags: [] });
  });

  it("doesn't mark the extras of an Intent as copied, as getExtras() does", () => {
    const sent = Intent.$new("android.intent.action.SEND");
    sent.putExtra("greeting", "hello");
    const parcel = Java.use("android.os.Parcel").obtain();
    sent.writeToParcel(parcel, 0);
    parcel.setDataPosition(0);
    const received = Java.cast(Intent.CREATOR.value.createFromParcel(parcel), Intent);
    parcel.recycle();
    expect(received.getStringExtra("greeting")).toBe("hello");
    const isMarked = () => !(Java.cast(received.mExtras.value, Java.use("android.os.BaseBundle")).mOwnsLazyValues?.value ?? true);

    expect(isMarked()).toBe(false);
    expect(valueOf("android.content.Intent", received).extras).toEqual({ greeting: typedString("hello") });
    expect(isMarked()).toBe(false);
  });

  it("shows an SMS with its sender and its time in UTC", () => {
    const pdu = "07911326040000f0040b911346610089f60000208062917314080cc8f71d14969741f977fd07";
    const bytes = pdu.match(/../g)!.map((byte) => (parseInt(byte, 16) << 24) >> 24);
    const message = Java.use("android.telephony.SmsMessage").createFromPdu(javaBytes(...bytes), "3gpp");

    expect(valueOf("android.telephony.SmsMessage", message)).toMatchObject({
      originatingAddress: "+31641600986",
      serviceCenterAddress: "+31624000000",
      messageBody: "How are you?",
      messageClass: "UNKNOWN",
      timestamp: "2002-08-26T19:37:41.000Z",
      pdu: `0x${pdu}`,
    });
  });

  it("shows a Location with its time in UTC", () => {
    const location = Java.use("android.location.Location").$new("gps");
    location.setLatitude(47.3769);
    location.setLongitude(8.5417);
    location.setTime(int64(0));

    expect(valueOf("android.location.Location", location)).toMatchObject({
      provider: "gps",
      latitude: 47.3769,
      longitude: 8.5417,
      time: "1970-01-01T00:00:00.000Z",
      hasAltitude: false,
      mock: false,
    });
  });

  it("shows the cipher of a biometric CryptoObject", () => {
    const cipher = Java.use("javax.crypto.Cipher").getInstance("AES/GCM/NoPadding");
    const crypto = Java.use("android.hardware.biometrics.BiometricPrompt$CryptoObject").$new(cipher);
    const result = Java.use("android.hardware.biometrics.BiometricPrompt$AuthenticationResult").$new(crypto, 2);

    const decoded = valueOf("android.hardware.biometrics.BiometricPrompt$AuthenticationResult", result);

    expect(decoded.authenticationType).toBe(2);
    expect(decoded.cryptoObject.crypto).toMatchObject({ type: "javax.crypto.Cipher", value: { algorithm: "AES/GCM/NoPadding" } });
  });

  it("shows a WebResourceResponse without reading its data", () => {
    const data = Java.use("java.io.ByteArrayInputStream").$new(javaBytes(1, 2, 3));
    const response = Java.use("android.webkit.WebResourceResponse").$new("text/html", "utf-8", data);

    expect(valueOf("android.webkit.WebResourceResponse", response)).toMatchObject({ mimeType: "text/html", encoding: "utf-8" });
    expect(data.available()).toBe(3);
  });

  it("shows SharedPreferences by their file and entries, and an Editor by what it changes", () => {
    const preferences = application().getSharedPreferences("frooky_test", 0);
    const editor = preferences.edit();
    editor.clear();
    editor.putString("token", "abc");

    const { file, entries } = valueOf("android.content.SharedPreferences", preferences).value;

    expect(file).toMatch(/\/shared_prefs\/frooky_test\.xml$/);
    expect(entries).toEqual(typed("java.util.HashMap", {}));
    expect(valueOf("android.content.SharedPreferences$Editor", editor).value).toEqual({
      modified: typed("java.util.HashMap", { token: typedString("abc") }),
      clear: true,
    });
  });

  it("shows a database by its path and a statement by its SQL and arguments", () => {
    const database = Java.use("android.database.sqlite.SQLiteDatabase").create(null);
    const statement = database.compileStatement("SELECT ?");
    statement.bindString(1, "x");

    expect(valueOf("android.database.sqlite.SQLiteDatabase", database)).toEqual({ path: ":memory:" });
    expect(valueOf("android.database.sqlite.SQLiteStatement", statement)).toEqual({ sql: "SELECT ?", args: [typedString("x")] });
    statement.close();
    database.close();
  });

  it("shows whose a context is, also through the objects that wrap it", () => {
    const packageName = application().getPackageName();
    const context = Java.cast(application(), Java.use("android.content.Context"));
    const wrapped = Java.use("android.view.ContextThemeWrapper").$new(Java.use("android.content.ContextWrapper").$new(context), 0);
    const settingsApp = context.createPackageContext("com.android.settings", 3);
    const decode = (value: Java.Wrapper) => valueOf("android.content.Context", value).value;

    expect(decode(application())).toMatchObject({ packageName, userId: 0 });
    expect(decode(wrapped)).toEqual(decode(application()));
    expect(decode(context.createDeviceProtectedStorageContext()).flags).toContain("CONTEXT_DEVICE_PROTECTED_STORAGE");
    expect(decode(settingsApp)).toMatchObject({ packageName: "com.android.settings" });
    expect(decode(settingsApp).flags).toContain("CONTEXT_INCLUDE_CODE");
    expect(decode(settingsApp).flags).toContain("CONTEXT_IGNORE_SECURITY");
    expect(decode(Java.use("android.content.ContextWrapper").$new(null))).toBeNull();
  });

  it("shows a WebView by its class and id, also one of the app", async () => {
    const AppWebView = registerTestClass({
      name: "frooky.test.AppWebView",
      superClass: Java.use("android.webkit.WebView"),
      methods: {
        $init: {
          returnType: "void",
          argumentTypes: ["android.content.Context"],
          implementation: function (this: Java.Wrapper, context: Java.Wrapper) {
            this.$super.$init(context);
          },
        },
      },
    });
    const decoder = new JavaDecoderResolver({ type: "android.webkit.WebView", settings: DEFAULT_BASE_DECODER_SETTINGS }).resolveDecoder();

    // A WebView can only be created on the main thread.
    const decodedWithId = (javaClass: Java.Wrapper) =>
      new Promise<[decoded: unknown, objectId: string]>((resolve, reject) =>
        Java.scheduleOnMainThread(() => {
          try {
            const webView = javaClass.$new(application());
            resolve([decoder.decode(webView), javaIdentityHashCode(webView)]);
          } catch (e) {
            reject(e);
          }
        }),
      );

    const [decoded, objectId] = await decodedWithId(Java.use("android.webkit.WebView"));
    expect(decoded).toEqual({ type: "android.webkit.WebView", value: "android.webkit.WebView", objectId });
    const [decodedOfApp, idOfApp] = await decodedWithId(AppWebView);
    expect(decodedOfApp).toEqual({
      type: "android.webkit.WebView",
      value: { type: "frooky.test.AppWebView", value: "frooky.test.AppWebView" },
      objectId: idOfApp,
    });
  });

  it("shows an object that an app works with by its class and id", () => {
    const looper = Java.use("android.os.Looper").getMainLooper();
    for (const [type, value] of [
      ["android.os.Looper", looper],
      ["android.os.Handler", Java.use("android.os.Handler").$new(looper)],
      ["android.content.res.Resources", application().getResources()],
    ]) {
      const decoded = new JavaDecoderResolver({ type, settings: DEFAULT_BASE_DECODER_SETTINGS }).resolveDecoder().decode(value as Java.Wrapper);
      expect(decoded.value).toBe(type);
      expect(decoded.objectId).toMatch(/^[0-9a-f]+$/);
    }
  });
});

describe("Java", () => {
  it("shows the key and the value of a map entry, and the message and cause of an exception", () => {
    const entry = Java.use("java.util.AbstractMap$SimpleEntry").$new(javaString("k"), javaString("v"));
    const cause = Java.use("java.lang.Exception").$new("inner");
    const error = Java.use("java.lang.RuntimeException").$new("outer", cause);

    expect(valueOf("java.util.Map$Entry", entry).value).toEqual({ key: typedString("k"), value: typedString("v") });
    expect(valueOf("java.lang.RuntimeException", error)).toEqual({
      message: "outer",
      cause: typed("java.lang.Exception", { message: "inner" }),
    });
    expect(valueOf("java.lang.RuntimeException", Java.use("java.lang.RuntimeException").$new())).toEqual({});
  });

  it("shows the content of JSON", () => {
    const json = Java.use("org.json.JSONObject").$new('{"user": {"roles": ["admin"]}, "age": 42}');

    expect(valueOf("org.json.JSONObject", json)).toEqual({
      user: typed("org.json.JSONObject", { roles: typed("org.json.JSONArray", [typedString("admin")]) }),
      age: typed("java.lang.Integer", 42),
    });
  });

  it("shows what a reference refers to with its get(), as reading the field can end the app", () => {
    const reference = Java.use("java.lang.ref.WeakReference").$new(javaString("x"));

    expect(valueOf("java.lang.ref.WeakReference", reference)).toEqual({ referent: typedString("x") });
    expect(javaFields("java.lang.ref.WeakReference").map(({ name }) => name)).not.toContain("referent");
  });

  it("shows a connection by its URL and a class loader by its files", () => {
    const connection = Java.use("java.net.URL").$new("https://example.org/a").openConnection();
    const loader = Java.use("android.app.ActivityThread").currentApplication().getClassLoader();

    expect(valueOf("java.net.URLConnection", connection).value).toEqual({ url: "https://example.org/a" });
    expect(valueOf("java.lang.ClassLoader", loader).value.pathList).toMatch(/^DexPathList\[\[zip file ".*\.apk"\]/);
  });

  it("shows the text of a class, a path, a provider and a time zone", () => {
    const text = (value: Java.Wrapper) => valueOf("java.lang.Object", value).value;

    expect(text(Java.use("java.lang.String").class)).toBe("class java.lang.String");
    expect(text(Java.use("java.nio.file.Paths").get("/system/etc", strings()))).toBe("/system/etc");
    expect(text(Java.use("java.security.Security").getProvider("AndroidOpenSSL"))).toBe("AndroidOpenSSL");
    expect(text(Java.use("java.util.TimeZone").getTimeZone("Europe/Zurich"))).toBe("Europe/Zurich");
  });

  it("shows the fields of a class whose text leaves out what matters", () => {
    const cookie = Java.use("java.net.HttpCookie").$new("session", "abc");
    cookie.setSecure(true);
    const loopback = Java.use("java.net.NetworkInterface").getByName("lo");
    const entry = Java.use("java.security.KeyStore$SecretKeyEntry").$new(aesKey());

    expect(valueOf("java.net.HttpCookie", cookie)).toMatchObject({ name: "session", value: "abc", secure: true, httpOnly: false });
    expect(JSON.stringify(valueOf("java.net.NetworkInterface", loopback).addrs)).toContain("127.0.0.1");
    expect(valueOf("java.security.KeyStore$SecretKeyEntry", entry).sKey.value).toMatchObject({ algorithm: "AES", format: "RAW" });
    expect(Object.keys(valueOf("java.security.SecureRandom", Java.use("java.security.SecureRandom").$new()))).toEqual(["algorithm", "provider"]);
  });

  it("shows a Configuration without changing it, as its toString() does", () => {
    const configuration = Java.use("android.content.res.Configuration").$new();
    configuration.locale.value = Java.use("java.util.Locale").US.value;

    expect(valueOf("android.content.res.Configuration", configuration).locale).toBe("en_US");
    expect(configuration.mLocaleList.value.isEmpty()).toBe(true);
  });
});

describe("Java texts", () => {
  it("shows an enum by the name of its constant, also one whose constants have classes of their own", () => {
    const seconds = Java.use("java.util.concurrent.TimeUnit").SECONDS.value;
    // Its toString() returns `Days`.
    const days = Java.use("java.time.temporal.ChronoUnit").DAYS.value;

    expect(valueOf("java.lang.Thread$State", Java.use("java.lang.Thread$State").RUNNABLE.value)).toBe("RUNNABLE");
    expect(valueOf("java.lang.Object", Java.use("java.math.RoundingMode").HALF_UP.value)).toEqual(typed("java.math.RoundingMode", "HALF_UP"));
    expect(valueOf("java.lang.Object", seconds).value).toBe("SECONDS");
    expect(valueOf("java.time.temporal.ChronoUnit", days)).toBe("DAYS");
  });

  it("shows the text of a CharSequence, a number of any size, and a date in UTC", () => {
    expect(valueOf("java.lang.StringBuilder", Java.use("java.lang.StringBuilder").$new("abcdef"), { maxLength: 3 })).toBe("abc...");
    expect(valueOf("java.math.BigInteger", Java.use("java.math.BigInteger").$new("123456789012345678901"))).toBe("123456789012345678901");
    expect(valueOf("java.math.BigDecimal", Java.use("java.math.BigDecimal").$new("1.50"))).toBe("1.50");
    expect(valueOf("java.util.Date", Java.use("java.util.Date").$new(int64(0)))).toBe("1970-01-01T00:00:00.000Z");
  });

  it("shows a time that is beyond the dates of JavaScript, e.g. of what never expires, as its number", () => {
    const warn = spyOn(logger, "warn");
    const never = int64("9223372036854775807");
    const location = Java.use("android.location.Location").$new("gps");
    location.setTime(never);
    const dateOf = (milliseconds: Int64) => valueOf("java.util.Date", Java.use("java.util.Date").$new(milliseconds));

    try {
      expect(dateOf(never)).toBe("9223372036854775807");
      expect(dateOf(int64("-9223372036854775808"))).toBe("-9223372036854775808");
      expect(dateOf(int64("8640000000000000"))).toBe("+275760-09-13T00:00:00.000Z");
      expect(valueOf("android.location.Location", location).time).toBe("9223372036854775807");
      expect(warn.mock.calls).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("Java lists", () => {
  it("lists the elements of an Iterable, each by its own class", () => {
    expect(valueOf("java.util.List", javaList("a", null, integer(1), javaList()))).toEqual(
      typed("java.util.ArrayList", [typedString("a"), typed("null", null), typed("java.lang.Integer", 1), typed("java.util.ArrayList", [])]),
    );
  });

  it("cuts a list at maxItems and its texts at maxLength, and stops at maxDepth", () => {
    expect(valueOf("java.util.ArrayList", javaList("first", "second", "third"), { maxItems: 2, maxLength: 3 })).toEqual([
      typedString("fir..."),
      typedString("sec..."),
      "[truncated at 2]",
    ]);
    expect(valueOf("java.util.ArrayList", javaList(javaList("a")), { maxDepth: 1 })).toEqual([typed("java.util.ArrayList", MAX_DEPTH_MARKER)]);
  });

  it("shows what a read-only or synchronized view wraps", () => {
    const Collections = Java.use("java.util.Collections");

    expect(valueOf("java.util.List", Collections.unmodifiableList(javaList("a"))).value).toEqual([typedString("a")]);
    expect(valueOf("java.util.Map", Collections.synchronizedMap(javaMap([["a", "b"]]))).value).toEqual({ a: typedString("b") });
  });

  it("doesn't read an Iterable that this changes", () => {
    const directory = Java.use("java.nio.file.Paths").get("/system/etc", Java.array("java.lang.String", []));
    const stream = Java.use("java.nio.file.Files").newDirectoryStream(directory);

    expect(Array.isArray(valueOf("java.nio.file.DirectoryStream", stream).value)).toBe(false);
    // The second call of iterator() would throw.
    expect(stream.iterator().hasNext()).toBe(true);
    Java.cast(stream, Java.use("java.io.Closeable")).close();
  });

  it("stops expanding a list that holds itself once the items of the value are used up", () => {
    const list = javaList();
    for (let i = 0; i < 100; i++) list.add(list);
    const decoder = new JavaDecoderResolver({ type: "java.util.ArrayList", settings: DEFAULT_BASE_DECODER_SETTINGS }).resolveDecoder();
    const start = Date.now();

    expect(JSON.stringify(decodeWithItemBudget(decoder, list))).toContain(MAX_ITEMS_PER_VALUE_MARKER);
    expect(Date.now() - start).toBeLessThan(10_000);
  });
});

describe("Java maps", () => {
  it("shows a map as an object, also with a null key, equal texts and `__proto__`", () => {
    const map = javaMap([
      ["__proto__", "a"],
      [null, "b"],
      ["null", null],
    ]);

    expect(JSON.stringify(valueOf("java.util.LinkedHashMap", map))).toBe(
      '{"__proto__":{"type":"java.lang.String","value":"a"},"null":{"type":"java.lang.String","value":"b"},"null #2":{"type":"null","value":null}}',
    );
  });

  it("cuts a map at maxItems and its texts, but not its keys, at maxLength, and stops at maxDepth", () => {
    const map = javaMap([
      ["session", "abcdef"],
      ["b", javaList()],
    ]);

    expect(valueOf("java.util.LinkedHashMap", map, { maxItems: 1, maxLength: 3 })).toEqual({
      session: typedString("abc..."),
      "...": "[truncated at 1]",
    });
    expect(valueOf("java.util.LinkedHashMap", map, { maxDepth: 1 }).b).toEqual(typed("java.util.ArrayList", MAX_DEPTH_MARKER));
    expect(valueOf("java.util.LinkedHashMap", map, { maxDepth: 1 }).session).toEqual(typedString("abcdef"));
  });

  it("reads a map that is an Iterable too as a map", () => {
    const Headers = registerTestClass({
      name: "frooky.test.Headers",
      superClass: Java.use("java.util.LinkedHashMap"),
      implements: [Java.use("java.lang.Iterable")],
      methods: {
        iterator: { returnType: "java.util.Iterator", argumentTypes: [], implementation: () => null },
        // The bridge wants an implementation for the default methods too.
        spliterator: { returnType: "java.util.Spliterator", argumentTypes: [], implementation: () => null },
        forEach: { returnType: "void", argumentTypes: ["java.util.function.Consumer"], implementation: () => undefined },
      },
    });
    const headers = Headers.$new();
    headers.put("Accept", "text/html");

    expect(valueOf("java.util.Map", headers, { decoder: "elements" })).toEqual({ Accept: typedString("text/html") });
  });

  it("shows a key like any other value if that is a text, otherwise by its class and id", () => {
    const map = javaMap([
      [Java.use("java.lang.Thread$State").NEW.value, "enum"],
      [integer(5), "number"],
      [Java.use("java.lang.String").class, "class"],
      [Java.use("java.io.File").$new("/data/x"), "file"],
      [Java.use("java.util.Date").$new(int64(0)), "date"],
      [javaList("a"), "list"],
      [Java.use("java.util.Random").$new(), "object"],
    ]);

    const [list, object, ...others] = Object.keys(valueOf("java.util.LinkedHashMap", map)).reverse();

    // JavaScript puts a number first.
    expect(others.reverse()).toEqual(["5", "NEW", "class java.lang.String", "/data/x", "1970-01-01T00:00:00.000Z"]);
    expect([list, object].map((key) => key.replace(/@[0-9a-f]+$/, "@"))).toEqual(["java.util.Random@", "java.util.ArrayList@"]);
  });

  it("shows the columns of ContentValues", () => {
    const values = Java.use("android.content.ContentValues").$new();
    values.put("name", "Alice");
    values.put("blob", javaBytes(0, 1));
    values.putNull("empty");

    const decoded = valueOf("android.content.ContentValues", values);

    expect(decoded).toEqual({ name: typedString("Alice"), blob: typed("[B", "0x0001"), empty: typed("null", null) });
    expect(valueOf("android.content.ContentValues", Java.cast(values, Java.use("java.lang.Object")), { maxItems: 1 })["..."]).toBe(
      "[truncated at 1]",
    );
  });
});
