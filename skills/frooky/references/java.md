# Java and Kotlin Hooks (Android)

A `javaClass` collection hooks methods of one class, or of every class that matches a pattern. frooky reads the parameter and return types by reflection, so a method name alone is a complete hook.

```yaml
hookCollections:
  # Docs: https://developer.android.com/reference/javax/crypto/Cipher
  - javaClass: javax.crypto.Cipher
    hooks:
      - getInstance # short form: every overload
      - [doFinal, { byteFormat: hex }] # short form with settings
      - method: init # long form: one overload
        params:
          - [int, opmode, { decoder: { constant: { names: "*_MODE" } } }]
          - [java.security.Key, key]
        settings:
          javaStackTrace: true
```

## Classes and Methods

- **Classes have their fully qualified name with dots**, e.g. `javax.crypto.Cipher`. `com/example/Session` and `Lcom/example/Session;` are rejected.
- **A nested class is written with `.`**, as in the API reference: `android.security.keystore.KeyGenParameterSpec.Builder`. Classes nested in one whose name starts with a lowercase letter (apps minified with R8, e.g. `a.b$c`), and anonymous classes (`MastgTest$1`), need the `$`.
- **A constructor is `$init`.**
- **Kotlin code has the names and types that it has in Java:** a function outside a class in `Utils.kt` is in the class `UtilsKt`, one of a `companion object` in `Api.Companion`, and a property `token` is `getToken`.
- **A Kotlin function with a value class** has a hash in its name, e.g. `login-a1B2c3D`. `login` finds it too. In `params`, write the type that the value class holds, e.g. `String`, and not the value class.
- **An `internal` function of Kotlin** has the name of its module at the end, e.g. `sign$app`. `sign` finds it too.
- **A `UInt` or `ULong` of Kotlin** is shown as an `int` or `long`, so a large value is negative.
- **A `suspend` function of Kotlin** is declared as in Kotlin, or with a `kotlin.coroutines.Continuation` as its last parameter. If it has to wait, its event comes when the result is there. `COROUTINE_SUSPENDED` as the `returnValue` means that frooky didn't see the result, e.g. because it stopped first. In an app minified with R8, frooky doesn't recognize `suspend` functions: leave out `params`, and expect `COROUTINE_SUSPENDED`, and for some functions a second event with the result but without the arguments.
- **A hook is on the closest code of the method:** that of the named class, or of the next superclass that has it. It records every call that runs this code, also on objects of a subclass that inherits it: `objectClass` in the event is then the class of the object.
- **A subclass that overrides the method** isn't hooked, unless `includeSubclasses: true` is next to `javaClass`. Set it for a method that apps override, e.g. `onReceivedSslError` of `android.webkit.WebViewClient`, as an obfuscated app hides the name of its own class. If you know the class or the package of the app, name it instead, e.g. `javaClass: org.owasp.mastestapp.**`.
- **An inherited method is found by its name or a pattern too.** Without `params`, a name stands for every overload that an object of the class has: its own ones and those that it inherits, e.g. `setText(CharSequence)` of `TextView` for `android.widget.EditText`. frooky then records only the calls on instances of the hooked class and its subclasses. The hook still runs for every call of the method in the process, so declare `params` if the superclass is used everywhere, e.g. `java.util.HashMap`.
- **An interface and an `abstract` class stand for every class below them,** also for those that load later. So name the public type, e.g. `javax.net.ssl.X509TrustManager`, `java.security.MessageDigest` or `android.webkit.WebSettings`, and not the private class that implements it. In the event, `javaClass` is the interface, and `objectClass` the class of the object. They don't need `includeSubclasses`.
- **Each method with code of its own needs a hook,** and frooky warns above 100 for one line. Avoid `"*"` on a class with many inherited methods, e.g. an activity, and interfaces that everything implements, e.g. `java.lang.Runnable`.
- **To hook only the classes of the app,** name its package, e.g. `javaClass: org.owasp.mastestapp.**` with `checkServerTrusted`. A `callerFilter` says where a call comes from, and not which class it reaches.
- **Not hooked:** a `default` method in classes that don't override it, and implementations that the app creates with `java.lang.reflect.Proxy`, e.g. an API interface of Retrofit. For these, hook `invoke` of `java.lang.reflect.InvocationHandler`.
- **A class of a custom class loader** needs `classLoader: <fully qualified ClassLoader class>` next to `javaClass`.

## Overloads and Types

- **Without `params`, every overload is hooked.** With `params`, only the overload with exactly these types. For two overloads, write two hooks with the same `method`. `params: []` is the overload without parameters.
- **A Java hook declares no return type.** `returns` only takes settings, e.g. `returns: { decoder: string }`. Without `params`, it applies to every overload.
- **Types are written as in Java, without type arguments:** `int`, `java.lang.String`, `"byte[]"`, `"java.lang.String[]"`, `java.util.List`. Quote array types.
- **The package can be left out** (`String`, `List`), unless several overloads fit. `javaClass`, `classLoader` and the `class` of `constant` and `bitmask` always need it.
- **The syntax of Frida works too** (`"[B"`, `"[Ljava.lang.String;"`, `Outer$Inner`), but write Java style.

## Wildcards

| Pattern              | Matches                                                                                                               |
| -------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `*` in `javaClass`   | One package segment or part of one, e.g. `org.owasp.*.HttpClient`. Never across a `.` of a package                    |
| `**` in `javaClass`  | Across package segments, e.g. `org.owasp.**.HttpClient`, also `org.owasp.HttpClient`                                  |
| `*` in a method name | Any characters, e.g. `get*` or `"*Final"`, also inherited methods, but none of `java.lang.Object` and no constructors |

Quote a value that starts with `*`. A pattern hooks every overload of every matching method, which can be many: use it to explore, and name the methods in the final file.

## Values

- **A buffer the method fills** needs `direction: out`, e.g. the `output` of `Cipher.doFinal(byte[] output, int outputOffset)`. One that it changes in place needs `inout`.
- **A part of an array** (`byte[] b, int off, int len`) needs `{ slice: { offset: off, length: len } }`, with the names of the other parameters.
- **A number with names:** `constant` and `bitmask` read the `static final` fields of the collection's `javaClass` and its superclasses and interfaces, or of a `class`. `names` says which constants to use, with a name, a pattern or a list of both:

  ```yaml
  - javaClass: javax.crypto.Cipher
    hooks:
      - method: init
        params:
          - [int, opmode, { decoder: { constant: { names: "*_MODE" } } }]
          - [java.security.Key, key]

  - javaClass: android.security.keystore.KeyGenParameterSpec.Builder
    hooks:
      - method: $init
        params:
          - [java.lang.String, keystoreAlias]
          - [int, purposes, { decoder: { bitmask: { class: android.security.keystore.KeyProperties, names: "PURPOSE_*" } } }]
  ```

  If no single pattern fits, use a list, which uses each constant that at least one entry matches. An entry that matches nothing is left out with a warning:

  ```yaml
  - javaClass: android.content.pm.PackageManager
    hooks:
      # One overload: getPackageInfo(String packageName, int flags)
      - method: getPackageInfo
        params:
          - type: java.lang.String
            name: packageName
          - type: int
            name: flags
            settings:
              decoder:
                bitmask:
                  names:
                    ["GET_*S", GET_META_DATA, GET_INSTRUMENTATION,
                     MATCH_SYSTEM_ONLY, MATCH_APEX, MATCH_DIRECT_BOOT_AWARE, MATCH_DIRECT_BOOT_UNAWARE]
  ```

  Prefer this over copying values from the documentation. **Always set `names` to the constants that the documentation of the API lists for this parameter:** frooky can't tell constants with the same value apart. It shows such a value as a number (a flag as hex) and logs a warning, also if `names` still matches several of them: list only the one that is meant. In `Cipher`, `1` is `ENCRYPT_MODE` for the `opmode` of `init` (`*_MODE`), but `PUBLIC_KEY` for the `wrappedKeyType` of `unwrap` (`*_KEY`). The same applies to flags, e.g. `FLAG_ACTIVITY_*` and `FLAG_RECEIVER_*` of `Intent`.

- **An object is shown by its own `toString()`**, unless frooky knows more about its class, also an object of the app, e.g. of a Kotlin `data class`. `decoder: fields` shows the fields of any object, e.g. if the text hides a password.
- **An object without a `toString()` is shown by its class and id**, e.g. `com.example.Session@75da55a`. To see what it holds, name the fields that matter, at the value or in `types`: `decoder: { fields: [token, [isAdmin, admin]] }`, where `[isAdmin, admin]` gives a field another name. `decoder: fields` shows all, also the private ones. An object in a field needs an entry of its own in `types`. Reading a field runs no code. If a name is wrong, the warning lists the fields that the class has.
- **What only a method tells:** `decoder: { call: [isExpired] }`, also together with `fields`. The event has it as `isExpired`. Only methods without arguments. **`call` runs code of the app and can change what it does,** so use it only if no field has the value, name the methods instead of a pattern such as `"get*"`, and say so in a comment of the hook file.
- **A list or a map of the app**, e.g. Gson's `LinkedTreeMap`, is shown by its `toString()` too, which can come from a superclass. `decoder: elements` shows its elements.
- **A class that several hooks pass around** gets an entry in `types` at the top of the file. It applies to every value of the class and its subclasses, also nested ones:

  ```yaml
  types:
    com.example.Session:
      decoder: { fields: [token, user], call: [isExpired] }
      maxLength: 20

  hookCollections:
    - javaClass: com.example.Api
      hooks:
        - login
        - refresh
  ```

- **In an app minified with R8**, the fields have names such as `a`: name them with `[a, token]`.
- **The same object in several events:** `{ objectId: true }` adds the `objectId` of the events about an object to its value, e.g. to find which `Cipher` uses which key.

## Timing and Filters

- **Framework classes**, e.g. `javax.crypto.Cipher`, are hooked before a spawned app is resumed. **The app's own classes** are hooked at `targetReady`, just before its code runs. `installEarly` is only for native hooks.
- **`callerFilter`** matches `<class>.<method>` anywhere on the Java stack, except the hooked method itself, e.g. `{ startsWith: org.owasp.mastestapp. }` for the app's own code, also if it calls the method through a library. It is the fastest filter if all hooks of the method have one. In a coroutine of Kotlin that has waited, the callers of its function aren't on the stack anymore: filter by the class or the package, not by a method.
- **Stack traces:** only `javaStackTrace`.

## Blocked Methods

frooky skips these hooks with a warning, as they break the app:

| Method                                                                             | Hook instead                                        |
| ---------------------------------------------------------------------------------- | --------------------------------------------------- |
| `java.lang.String.$init`                                                           | `newStringFrom*` of `java.lang.StringFactory`       |
| `java.lang.Object.$init`, `java.lang.Object.getClass`                              |                                                     |
| `java.lang.Class.forName(java.lang.String)`                                        | The overload with a `ClassLoader`                   |
| `java.lang.System.loadLibrary`, `java.lang.Runtime.loadLibrary(java.lang.String)`  | The native function `android_dlopen_ext`, with care |
| `java.lang.System.load`, `java.lang.Runtime.load(java.lang.String)`                | The native function `android_dlopen_ext`, with care |
| `newUpdater` of the `Atomic*FieldUpdater` classes in `java.util.concurrent.atomic` |                                                     |
| `dalvik.system.VMStack.getStackClass2`, `sun.reflect.Reflection.getCallerClass`    |                                                     |

Avoid methods of widely used classes, e.g. of `String` or `HashMap`, or `hashCode` and `toString` of `java.lang.Object`: the app gets slow even if a filter drops most calls.

More: [Hook Declaration](https://github.com/frooky-org/frooky/blob/main/docs/hook-declaration.md#java-hooks), [Decoders for Java Hooks](https://github.com/frooky-org/frooky/blob/main/docs/decoders/java.md), [examples](https://github.com/frooky-org/frooky/tree/main/docs/examples/android/java).
