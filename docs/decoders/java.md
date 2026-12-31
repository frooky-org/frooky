# Decoders for Java Hooks

What is special about the values in Java and Kotlin hooks. What all languages share is in [Decoders](./README.md).

<!-- TOC -->

- [The Class at Runtime Decides](#the-class-at-runtime-decides)
- [Known Types](#known-types)
  - [Interfaces and Superclasses](#interfaces-and-superclasses)
  - [Classes of the App](#classes-of-the-app)
- [Objects and Fields](#objects-and-fields)

<!-- /TOC -->

## The Class at Runtime Decides

frooky decodes an object by the class that it has at runtime. The type that you write in `params` only selects the overload. If you declare `java.lang.Object` and the app passes a `HashMap`, you see a map, and the event names [both types](../output.md#common-event-fields).

## Known Types

frooky knows many classes and interfaces of Android, Java and Kotlin, and decodes them by what matters in them. For example:

| Type                                 | Decoded as                                                                                                         |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `java.util.Map`, `android.os.Bundle` | Its entries                                                                                                        |
| `android.content.Intent`             | Action, data, extras, flags by name, component, ...                                                                |
| `javax.crypto.Cipher`                | Transformation, mode, provider and IV                                                                              |
| `java.security.Key`                  | Algorithm, format and the key as hex. The key is `null` if it is in the Android Keystore, as the app can't read it |
| `java.security.cert.X509Certificate` | Subject, issuer, validity, public key, SHA-256 fingerprint, ...                                                    |
| An enum                              | Its name                                                                                                           |
| `java.util.Date`                     | `"2026-12-23T09:50:00.000Z"`, in UTC                                                                               |

The full list is in [`javaRegistry.ts`](../../frooky/agent/src/android/java/decoders/framework/javaRegistry.ts). A few types that need code are in the [folder above it](../../frooky/agent/src/android/java/decoders/), e.g. a cursor.

### Interfaces and Superclasses

**A known type also applies to every class that implements or extends it.** The class itself doesn't have to be known. For example, `Signature.initSign()` gets a private key:

```yaml
javaClass: java.security.Signature
hooks:
  - method: initSign
    params:
      - [java.security.PrivateKey, privateKey]
```

At runtime, the key is an `OpenSSLECPrivateKey`, an internal class that frooky doesn't know. But this class implements `java.security.Key`, so frooky decodes it like every other key:

```json
{
  "type": "java.security.PrivateKey",
  "name": "privateKey",
  "value": {
    "type": "com.android.org.conscrypt.OpenSSLECPrivateKey",
    "value": {
      "algorithm": "EC",
      "format": "PKCS#8",
      "encoded": "0x3081870201003013..."
    }
  }
}
```

frooky looks for a known type in this order, and takes the first one:

1. The class itself: `OpenSSLECPrivateKey`
2. Its superclasses
3. The interfaces that it implements, each before those that it extends: `PrivateKey`, then `Key`

**In `types`, it works in the same way.** With an entry for an interface, you decide about all classes that implement it, also about those whose names you don't know:

```yaml
types:
  java.security.PrivateKey: { decoder: { call: getAlgorithm } } # every private key
```

Your entries come before everything that frooky knows, so one for `java.lang.Object` also changes an `Intent`. The exceptions are a `String`, an array and a boxed value such as an `Integer`: only an entry for exactly their type changes them.

### Classes of the App

To see the entries of a `Map`, frooky has to call its methods. For a `HashMap`, that runs code of Android, which only returns the entries. But an app can write a `Map` of its own:

```kotlin
class Headers : LinkedHashMap<String, String>(), Iterable<Map.Entry<String, String>> {
    override fun iterator() = entries.iterator() // code of the app, which could do anything
}
```

**frooky doesn't run such code on its own,** as it could change what the app does. So you only see the text of the object, or its [fields](#objects-and-fields) if it has no `toString()`:

```json
{ "type": "org.owasp.mastestapp.Headers", "value": "{Accept=application/json}" }
```

**If you want the entries, ask for them** with [`decoder: elements`](./named-decoders.md#elements-decode-each-element):

```yaml
javaClass: org.owasp.mastestapp.MastgTest
hooks:
  - method: receiveHeaders
    params:
      - [org.owasp.mastestapp.Headers, headers, { decoder: elements }]
```

```json
{
  "type": "org.owasp.mastestapp.Headers",
  "name": "headers",
  "value": {
    "Accept": { "type": "java.lang.String", "value": "application/json" }
  }
}
```

This is the same for every known type that frooky reads by calling methods, e.g. a `Key` of the app: ask for its values with [`decoder: call`](./named-decoders.md#call-call-methods-of-an-object). Libraries in the app, e.g. OkHttp, count as code of the app too, except the standard library of Kotlin.

See [`01_java_types.yaml`](../examples/android/java/03_decoders/01_java_types.yaml), [`02_android_types.yaml`](../examples/android/java/03_decoders/02_android_types.yaml), [`05_crypto_types.yaml`](../examples/android/java/03_decoders/05_crypto_types.yaml) and [`08_fields_and_call.yaml`](../examples/android/java/03_decoders/08_fields_and_call.yaml).

## Objects and Fields

An object without a known type is decoded by its `toString()`. If its class only has the one of `java.lang.Object`, you see its fields:

| Object                                                                | In the event                                                |
| --------------------------------------------------------------------- | ----------------------------------------------------------- |
| `java.io.File`, which has a `toString()`                              | `"/data/x"`                                                 |
| A `data class` of Kotlin, which gets a `toString()` from the compiler | `"User(name=alice, isAdmin=true)"`                          |
| Any other class of the app                                            | `{ "token": "eyJhbGciOi...", "user": { "name": "alice" } }` |

- **All fields with a value** are shown, also private and inherited ones, but no static ones.
- **Limits:** frooky decodes the fields of an object and of the objects in it, but no deeper, and only if an object has at most 50 fields. Otherwise, or if no field has a value, you see the class and the [`objectId`](../output.md#objectid), e.g. `com.example.Session@75da55a`. With [`decoder: fields`](./named-decoders.md#fields-choose-the-fields-to-decode), the object itself has no such limits, but the objects in it still do.
- **If the `toString()` hides something,** e.g. a password as `***`, use `decoder: fields`.
- **In an app minified with R8,** fields have names such as `a`. Give them a name with `fields: [[a, token]]`. If a superclass has an `a` too, it is shown with its class, e.g. `com.example.Base.a`.
- **Objects without data of their own,** e.g. a `WebView` or a `Handler`, are only shown by their class and `objectId`.
- **`"[not unpacked yet]"`** stands for a value of a received `Bundle` that the app hasn't read yet, and **`"[not read yet]"`** for the rows of a cursor before the app reads the first one. frooky [doesn't read them itself](../under-the-hood/java.md#decoding-without-side-effects), as this could change what the app does.
