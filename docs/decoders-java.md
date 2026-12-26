# Decoders for Java Hooks

How frooky shows the parameters and return values of Java and Kotlin methods. [Decoders](./decoders.md) describes the settings and the decoders that all hooks share, and [How frooky Picks a Decoder](./decoder-resolution.md) which one a value gets.

<!-- TOC -->

- [What frooky Shows](#what-frooky-shows)
- [Known Classes](#known-classes)
  - [Crypto and App Signing](#crypto-and-app-signing)
  - [Android](#android)
  - [Java](#java)
  - [Fields, Text or `hashCode`](#fields-text-or-hashcode)
- [Other Objects](#other-objects)
- [Fields of an Object](#fields-of-an-object)
- [Own Classes](#own-classes)
- [Decoders for Java Values](#decoders-for-java-values)
  - [`call` in Java Hooks](#call-in-java-hooks)
- [Return Values](#return-values)

<!-- /TOC -->

## What frooky Shows

frooky shows an object by its class at runtime, not by the type declared in the hook file. A parameter declared as `java.lang.Object` that receives a `HashMap` is shown as a map. If the two types differ, the value has the one at runtime too: `{ "type": "java.lang.Object", "value": { "type": "java.util.HashMap", "value": { ... } } }`.

| Value                                                                | Shown as                                                                                                                                      |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| A primitive value or its boxed class, e.g. `int` or `Integer`        | The value, see [Numbers and Null](./output.md#numbers-and-null) for those that JSON can't hold                                                |
| `String`, `char[]` and other text, e.g. a `StringBuilder`            | The text                                                                                                                                      |
| `byte[]`, `java.nio.ByteBuffer`                                      | Text or hex, see [`byteFormat`](./decoders.md#byteformat-choose-how-byte-buffers-are-decoded). A `ByteBuffer` also has its position and limit |
| An array, a list, a set or another `java.lang.Iterable`              | Its elements                                                                                                                                  |
| `java.util.Map`                                                      | Its entries, with the text of each key                                                                                                        |
| An enum                                                              | The name of the constant, even if the enum overrides `toString()`                                                                             |
| `java.util.Date`                                                     | The time in UTC, e.g. `"2026-12-23T09:50:00.000Z"`                                                                                            |
| A [class that frooky knows](#known-classes), or one that extends it  | What matters most of it, e.g. transformation, mode and IV of a `Cipher`                                                                       |
| [Any other object](#other-objects), of Android, the app or a library | The text of its `toString()`, or its fields if it has none of its own                                                                         |

See [`01_java_types.yaml`](./examples/android/java/03_decoders/01_java_types.yaml).

## Known Classes

frooky knows these classes and interfaces. An entry also applies to the classes that extend or implement it.

**What is `null`:** a field is left out, e.g. the `clipData` of most `Intent` objects or the `provider` of a `Cipher` before `init()`. If all fields that frooky names for a class are `null`, the object is `{}`, e.g. a `Throwable` without message and cause. What a method returns is kept, as in the `encoded` key of the Android Keystore.

### Crypto and App Signing

| Class                                                                                                         | Shown as                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `javax.crypto.Cipher`                                                                                         | `algorithm` (the transformation), `initialized`, `opmode` (`ENCRYPT_MODE`, ...), `provider`, and in `spi` the IV and the block size |
| `javax.crypto.Mac`                                                                                            | `algorithm`, `initialized`, `provider`, and in `spi` the length of the MAC                                                          |
| `java.security.Signature`, `MessageDigest`, `SecureRandom`                                                    | `algorithm` and `provider`, and the `state` of a `Signature` (`UNINITIALIZED`, `SIGN`, `VERIFY`)                                    |
| `java.security.Key`                                                                                           | `algorithm`, `format` and the `encoded` key as hex (`null` for a key of the Android Keystore)                                       |
| `KeySpec` and `AlgorithmParameterSpec` of `java.security.spec`, `KeyInfo` and `KeyProtection` of the Keystore | Their getters, e.g. IV and tag length of a `GCMParameterSpec`, with bytes as hex                                                    |
| `java.security.KeyPair`                                                                                       | The `public` and the `private` key                                                                                                  |
| `java.security.cert.X509Certificate`                                                                          | Subject, issuer, serial number, validity, algorithm, public key, subject alternative names and SHA-256 fingerprint                  |
| `android.content.pm.Signature`                                                                                | The `certificate` that signed the app, with the same fields                                                                         |
| `SigningInfo` and `InstallSourceInfo` of `android.content.pm`                                                 | Their getters, e.g. the certificates that signed an app, and the app that installed it                                              |
| `android.hardware.biometrics.BiometricPrompt.CryptoObject`                                                    | The `Cipher`, `Signature` or `Mac` that it wraps                                                                                    |

### Android

| Class                                                                                                                            | Shown as                                                                                                                                                                     |
| -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `android.content.Intent`                                                                                                         | Action, data, type, extras, flags by name, component, package, categories, ...                                                                                               |
| `android.os.Bundle`, `PersistableBundle`, `android.content.ContentValues`                                                        | Their entries                                                                                                                                                                |
| `android.content.ClipData`                                                                                                       | Its description, and text, HTML text, URI and `Intent` of each item                                                                                                          |
| `android.content.SharedPreferences` and its `Editor`                                                                             | The `file` with its `entries`, and the values that the `Editor` has `modified`                                                                                               |
| `SQLiteDatabase`, `SQLiteStatement` and `SQLiteCursor` of `android.database.sqlite`                                              | The `path`, the `sql` with its `args`, and of a cursor the position and the rows that the app has loaded so far                                                              |
| `android.app.job.JobParameters`                                                                                                  | Job ID, extras, `ClipData`, the URIs that triggered the job, and whether it is expedited or started by the user                                                              |
| `android.location.Location`                                                                                                      | Provider, coordinates, time, accuracy, altitude, speed, bearing, and whether it is mocked                                                                                    |
| `android.telephony.SmsMessage`                                                                                                   | Addresses, text, time, status and the raw message as hex                                                                                                                     |
| `android.webkit.WebResourceRequest`                                                                                              | URL, method, request headers, and whether it is for the main frame, a redirect or a gesture                                                                                  |
| `android.webkit.WebSettings`                                                                                                     | Whether JavaScript, content access, file access and Safe Browsing are enabled, whether a page from a file can read other files or any origin, and `mixedContentMode` by name |
| `WebResourceResponse`, `WebResourceError`, `WebMessage`, `ClientCertRequest`, `PermissionRequest` and others of `android.webkit` | Their getters                                                                                                                                                                |
| `dalvik.system.DexClassLoader`, `PathClassLoader`, ...                                                                           | The files that they load classes from (`pathList`)                                                                                                                           |

### Java

| Class                                          | Shown as                                      |
| ---------------------------------------------- | --------------------------------------------- |
| `java.lang.Throwable`                          | `message` and `cause`                         |
| `java.util.Map.Entry`                          | `key` and `value`                             |
| `java.net.URLConnection`                       | Its `url`                                     |
| `org.json.JSONObject`, `org.json.JSONArray`    | Their content, like a map and a list          |
| `javax.net.ssl.SSLParameters`                  | Its getters, e.g. protocols and cipher suites |
| `java.util.TimeZone`                           | Its ID, e.g. `"Europe/Zurich"`                |
| `java.lang.ref.WeakReference`, `SoftReference` | The object that they refer to (`referent`)    |

### Fields, Text or `hashCode`

frooky shows these classes in one of the general ways, because their `toString()` isn't enough, or because nothing else is needed:

- **All fields, as the `toString()` leaves out what matters,** e.g. whether a cookie is `secure`:
  - Java: `java.net.HttpCookie`, `java.net.NetworkInterface`, `java.security.KeyStore.Entry`, `java.security.cert.TrustAnchor`, `java.util.concurrent.CompletableFuture`, ...
  - Android: `android.app.Notification`, `android.app.job.JobInfo`, `android.content.pm.PackageInfo`, `android.net.http.SslError`, `android.nfc.NdefRecord`, `android.os.Message`, `android.os.ParcelFileDescriptor`, `android.telephony.SubscriptionInfo`, ...
- **All fields, as the `toString()` changes the object or asks another process:** `android.bluetooth.BluetoothDevice`, `android.content.res.Configuration`, `android.view.Display`
- **The `toString()`:** `java.lang.Class`, `java.nio.file.Path`, `android.view.View`, `android.content.pm.ApplicationInfo`, ...
- **The class and its [`hashCode`](./decoders.md#hashcode-follow-an-object),** as an app works with these objects and they hold no data of the call: `WebView`, `Resources`, `Handler`, `Looper`, `PendingIntent`, `java.lang.ClassLoader`, `java.util.concurrent.Executor`, `kotlin.coroutines.Continuation`
- **What identifies the context:** `android.content.Context`, also an `Activity`, a `Service` or an `Application`, is shown by the package that it belongs to, the user, and its flags, e.g. `CONTEXT_IGNORE_SECURITY`. frooky follows a wrapper to the context of Android, so it calls no method of the app.

The complete list is in [`javaRegistry.ts`](../frooky/agent/src/android/java/decoders/javaRegistry.ts), in the form of [`types`](#own-classes). To show one of these classes in another way, add it to `types` of your hook file.

See [`02_android_types.yaml`](./examples/android/java/03_decoders/02_android_types.yaml) and [`05_crypto_types.yaml`](./examples/android/java/03_decoders/05_crypto_types.yaml).

## Other Objects

Any other object, of Android, of the app or of a library in it, is shown by the text of its `toString()`. If its class has none of its own, the text would only be e.g. `java.net.DatagramPacket@48dacb6`, so frooky shows its fields:

| Object                                           | Shown as                                                                |
| ------------------------------------------------ | ----------------------------------------------------------------------- |
| `java.io.File`                                   | `"/data/x"`                                                             |
| `android.view.KeyEvent`                          | `"KeyEvent { action=ACTION_DOWN, keyCode=KEYCODE_A, scanCode=0, ... }"` |
| `java.net.DatagramPacket`                        | `{ "buf": "hi", "length": 2, "port": -1, ... }`                         |
| A `data class` of Kotlin, which has one          | `"User(name=alice, isAdmin=true)"`                                      |
| Another class of the app, without a `toString()` | Its fields, see [below](#fields-of-an-object)                           |

- **It can come from a superclass:** a list of the app that extends `AbstractList` is shown as `"[a, b]"`. [`decoder: elements`](./decoders.md#elements-show-each-element) shows its elements one by one.
- **If `toString()` throws,** frooky shows the fields. If it leaves out what matters, e.g. a password as `***`, choose [`decoder: fields`](./decoders.md#fields-choose-the-fields-to-show).

## Fields of an Object

For example, this Kotlin class has no `toString()`:

```kotlin
class UserProfile(val name: String, val age: Int, val isAdmin: Boolean)

class Session(val token: String, val user: UserProfile, private val createdAt: Long) {
    fun isExpired(): Boolean = System.currentTimeMillis() - createdAt > 3_600_000
}
```

```json
{
  "type": "org.owasp.mastestapp.Session",
  "value": { "createdAt": 0, "token": "eyJhbGciOiJIUzI1NiJ9", "user": { "age": 42, "isAdmin": true, "name": "alice" } }
}
```

- **All fields with a value** are shown, also private and inherited ones, sorted by name. Static fields are left out.
- **Limits:** two levels of objects and 50 fields, see [The Rules of Each Language](./decoder-resolution.md#the-rules-of-each-language).
- **In an app minified with R8**, fields have names such as `a`. [Name them](#own-classes) in `types`: `[a, token]`.

## Own Classes

[`types`](./decoders.md#types-decode-all-values-of-a-type) at the top of the hook file says how all values of a class are shown, wherever they are: as a parameter, as a return value, in a list or in a field of another object.

```yaml
types:
  org.owasp.mastestapp.Session:
    decoder: { fields: [token, user], call: [isExpired] }
    maxLength: 10
  org.owasp.mastestapp.UserProfile:
    decoder: { fields: [name, [isAdmin, admin]] }

hookCollections:
  - javaClass: org.owasp.mastestapp.MastgTest
    hooks:
      - receiveSession
```

```json
{
  "type": "org.owasp.mastestapp.Session",
  "value": { "token": "eyJhbGciOi...", "user": { "name": "alice", "admin": true }, "isExpired": true }
}
```

| Type                  | Applies to                                                                                                                                         |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `com.example.Session` | The class and the classes that extend it, or an interface and the classes that implement it. A nested class is written as `com.example.Api.Client` |
| `Session`             | Every class of this name, in any package                                                                                                           |
| `"byte[]"`            | The arrays of this type                                                                                                                            |

Two entries that are often useful:

```yaml
types:
  java.util.Map: { decoder: elements }        # the entries of every map, also of a map of the app
  com.example.Config: { decoder: hashCode }   # an object that says nothing about the call
```

See [`07_types.yaml`](./examples/android/java/03_decoders/07_types.yaml).

## Decoders for Java Values

Java hooks have the [built-in decoders](./decoders.md#built-in-decoders), of which `call` has rules of its own. See [`03_custom_decoders.yaml`](./examples/android/java/03_decoders/03_custom_decoders.yaml).

### `call` in Java Hooks

[`call`](./decoders.md#call-call-methods-of-an-object) shows what methods of an object return. **It runs code of the app: read [the warning](./decoders.md#call-call-methods-of-an-object) first.** This is what is special in Java:

- **A pattern** such as `"is*"` selects the public methods whose name matches and starts with `get`, `is` or `has`. `{ call: ["get*", "is*"] }` calls all getters.
- **It leaves out** those that change an object by their name: `getAnd*()`, e.g. of an `AtomicInteger`, `hasNext*()`, `getClass`, and every method that is only named `get`, `getInt`, `getLong` or the like, as it moves the position of a buffer. You can still name them.
- **A Kotlin property** has a method: `val token` is `getToken`, and `val isAdmin` is `isAdmin`. It is also a private field, so `fields: [token]` shows it without running code.

See [`08_fields_and_call.yaml`](./examples/android/java/03_decoders/08_fields_and_call.yaml).

## Return Values

frooky knows the return type from the app, so `returns` only says how to decode the value. It applies to the overload with the types of `params`, or to every overload without `params`. This shows the `int` that [`Intent.getFlags()`](<https://developer.android.com/reference/android/content/Intent#getFlags()>) returns as the names of its flags, see [`constant` and `bitmask`](./decoders.md#constant-and-bitmask-decode-named-constants):

```yaml
javaClass: android.content.Intent
hooks:
  - method: getFlags
    returns: { decoder: { bitmask: { fields: "FLAG_*" } } }
```

A method that returns the object that it was called on, e.g. `Intent.putExtra()`, is shown by the class and the `hashCode` of the object, see [A Java Method That Returns Its Own Object](./decoder-resolution.md#a-java-method-that-returns-its-own-object).
