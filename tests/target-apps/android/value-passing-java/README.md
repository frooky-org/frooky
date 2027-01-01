# Value Passing Java

The app passes values of many types to Kotlin methods, which return them unchanged. It is for testing frooky's decoders, and it is the host process of the agent tests.

| Values           | Types                                                                                                                                                                               |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Primitives       | `int`, `long`, `short`, `byte`, `float`, `double`, `boolean`, `char`                                                                                                                |
| Numbers and text | `BigInteger`, `BigDecimal`, `String`, `CharSequence`, `null`                                                                                                                        |
| Arrays           | Of every primitive, `String[]`, and nested arrays of objects and primitives                                                                                                         |
| Collections      | `List`, `Set`, `Map`, `Map.Entry`, nested lists, and `Headers`, a map of the app                                                                                                    |
| Android          | `Bundle`, `PersistableBundle`, `ContentValues`, `ClipData`, `Intent`, `Parcelable`, `Location`, `WebResourceRequest`                                                                |
| Cryptography     | `Key`, `KeySpec`, `AlgorithmParameterSpec`, `Cipher`, `Mac`, `Signature`, `MessageDigest`, `X509Certificate`, the `Signature` of an app, and `CryptoObject` of Android and AndroidX |
| Other objects    | `ByteBuffer`, enums, a value as `Any`, and the classes `UserProfile` and `Session` of the app                                                                                       |

For the examples in `docs/examples/android/java/`, the app also has:

- Overloads (`receiveOverloaded`), a constructor (`Secret`) and a static method (the top-level `receiveStatic`)
- Methods that write into their arguments (`fillSecret`, `toggleCase`)
- `receiveMode`, whose argument matches the constants `MODE_ENCRYPT`/`MODE_DECRYPT`
- `receiveBase64`, called with the base64 of a text and of 16 binary bytes, for `decoder: base64`
- `receiveNullable`, whose argument and return value may be null, for `set: ~`
- `receiveProfile` and `receiveSession`, which get objects of the app, one of which holds the other, for `types` in a hook file
- `appendSignature`, which changes the `StringBuilder` it gets, for `set` on an object that the method changes
- `openVault`, which returns `refused` because `isRooted` returns true, for `set` on a return value that the app depends on
- `openWallet`, which returns `refused` because `hasSu` finds a file that stands in for the `su` of a rooted device, for `set` on the return value of `File.exists`
- `trackEvent`, called both directly and through `ThirdPartySdk`, for stack traces and stack trace filters
- `CloudBackup.upload` and `LocalBackup.upload`, two classes with the same method, for class wildcards
- `Headers`, which inherits `put` from `java.util.HashMap`. The app calls `put` on a `Headers` and on a plain `LinkedHashMap`, for hooks on inherited methods
- `AppTrustManager` (`X509TrustManager`), `AppWebViewClient` (`WebViewClient`) and `Uri.getHost`, for hooks on interfaces, abstract classes and base classes
- `session.txt`, a file that the app deletes and then writes twice, and `Uri.parse` with a link that has a query, for `fields` and `call` on objects of Android
- `parsePort`, called with a number and with text that makes it throw a `NumberFormatException`, for hooks on methods that throw
- `receiveUserId`, whose argument and return value are a `value class` of Kotlin, so the compiler adds a hash to its name
- `loadCachedToken`, `refreshToken` and `fetchToken`, `suspend` functions of Kotlin: one that never suspends, one that goes on after it suspended, and one whose last call suspends
- `renewToken`, a `suspend` function that goes on in another thread, where it calls `signToken`, for stack traces. `signToken` is `internal`, so the compiler adds the name of the module to its name
- `receiveUnsigned`, called with a `UInt` above the largest `Int`
- `callPlatformApis`, which calls APIs of Android as other apps do: a dialog, logcat, preferences, a database in memory, intents (one for an activity that doesn't exist), files, cryptography, Base64, socket addresses and the Android ID. The example hooks on platform APIs record these calls
- `callSecurityApis`, which calls more of them that matter in a security test: an HMAC, TLS settings, a response header for a `WebView`, a key that needs the user, extras of an `Intent`, permissions, and checks of the device

The integration tests wait for the lines that `mastgTest()` logs, see [The Log of an App](../../README.md#the-log-of-an-app).
