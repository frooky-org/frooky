# Hook Declaration

How to declare the methods and functions that frooky hooks. The first chapters apply to every language, and the chapter of a language only has what is special there.

> [!TIP]
> [Best Practices](./best-practices.md#copy-the-official-declaration) says how to declare a hook well.

<!-- TOC -->

- [Structure](#structure)
- [Parameters and Return Values](#parameters-and-return-values)
- [General Rules](#general-rules)
  - [Inherited Methods](#inherited-methods)
  - [Interfaces and Abstract Classes](#interfaces-and-abstract-classes)
  - [`includeSubclasses`](#includesubclasses)
- [Wildcards](#wildcards)
- [Java Hooks](#java-hooks)
  - [Java Types](#java-types)
  - [Kotlin Functions](#kotlin-functions)
  - [Java Interfaces and Abstract Classes](#java-interfaces-and-abstract-classes)
  - [Class Wildcards](#class-wildcards)
  - [Class Loaders](#class-loaders)
  - [Limits of Java Hooks](#limits-of-java-hooks)
- [Native Hooks](#native-hooks)
  - [Known Functions](#known-functions)
  - [C Functions](#c-functions)
  - [Functions That Aren't Exported](#functions-that-arent-exported)
- [Objective-C Hooks](#objective-c-hooks)
  - [Objective-C Protocols](#objective-c-protocols)
  - [Abstract Classes of Apple](#abstract-classes-of-apple)
  - [Swift Classes](#swift-classes)
  - [Limits of Objective-C Hooks](#limits-of-objective-c-hooks)
- [Swift Hooks (Preview)](#swift-hooks-preview)
  - [Swift Types](#swift-types)
  - [Swift Protocols](#swift-protocols)
  - [Stripped Apps](#stripped-apps)
  - [Limits of Swift Hooks](#limits-of-swift-hooks)

<!-- /TOC -->

## Structure

A hook file lists its hook collections below [`hookCollections`](./hook-files.md#hookcollections). Most examples on this page leave this line out. Each collection has this structure, of which only the first key and `hooks` are required:

```yaml
javaClass: <class name>               # Or `module`, `objcClass` or `swiftType`
includeSubclasses: true               # Optional. Not for native hooks, see includeSubclasses
classLoader: <class name>             # Optional. Java, see Class Loaders
settings:                             # Optional. Override the file's settings for this collection
  <settings>
hooks:
  - <method name>                     # short form
  - [<method name>, { <settings> }]   # short form with settings
  - method: <method name>             # long form. In native hooks `symbol` or `offset`
    params:                           # Optional
      - <type>
      - [<type>, <name>]                                          # The events show the name next to the value
      - [<type>, { <settings> }]
      - [<type>, <name>, { <settings> }]
      - { type: <type>, name: <name>, settings: { <settings> } }  # The same in the long form
    returns: { <settings> }           # Optional. Long form: { settings: { <settings> } }
                                      # In native hooks a type, in the same forms as a parameter
    settings:                         # Optional. Override the collection's settings for this hook
      <settings>
```

The names are those of the official documentation:

| Language                                | First key                        | Hooks, e.g.                                                                         |
| --------------------------------------- | -------------------------------- | ----------------------------------------------------------------------------------- |
| [Java, Kotlin](#java-hooks)             | `javaClass: javax.crypto.Cipher` | `doFinal`, or `$init` for a constructor                                             |
| [C, C++](#native-hooks)                 | `module: libssl.so`              | `SSL_write` (in C++ the mangled name), or an `offset` for a function without a name |
| [Objective-C](#objective-c-hooks)       | `objcClass: NSUserDefaults`      | `"-setObject:forKey:"`                                                              |
| [Swift (preview)](#swift-hooks-preview) | `swiftType: Foundation.URL`      | `appendingPathComponent`, or `init(string:)` with its argument labels               |

- **The short form is a complete hook,** which records all arguments and the return value. Only a [C function](#c-functions) needs more, unless frooky [knows it](#known-functions).
- **A class or module that isn't loaded yet:** its hooks wait for it, see [When frooky Installs Each Hook](./hook-installation-timing.md#when-frooky-installs-each-hook).
- **A hook that can't be installed** is skipped with a warning that says why, e.g. because the method doesn't exist or is [blocked](./app-stability.md#blocked-functions).
- **An iPhone without a jailbreak** has [more limits](./ios.md#limits-without-a-jailbreak).

## Parameters and Return Values

frooky reads the types of a Java, Objective-C or Swift method from the app, so `params` and `returns` are optional there. Declare them to name the arguments, to select an overload, or to set how a value is decoded or filtered:

```yaml
javaClass: android.util.Base64
hooks:
  # static String encodeToString(byte[] input, int flags)
  - method: encodeToString
    params:
      - ["byte[]", input, { maxLength: 64 }]
      - [int, flags]
    returns: { decoder: base64 }
```

| Hook                  | `params`                                                                                                                                 | `returns`                                                                                                                   |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Java, Swift (preview) | All parameters of one overload. Their types select it, and `[]` the one without parameters. Without `params`, frooky hooks all overloads | Settings. Without `params`, they apply to all overloads                                                                     |
| Objective-C           | All parameters of the method                                                                                                             | Settings                                                                                                                    |
| Native                | From the first one up to the last that you need, see [C Functions](#c-functions)                                                         | The type, e.g. `int` or `[int, { errno: true }]`. Without it, only a [known function](#known-functions) has a `returnValue` |

- **For two overloads,** declare two hooks. The example doesn't record the other `encodeToString`, which has four parameters.
- **`params` that don't fit the method** skip the hook with a warning. To see the types of every overload in Java, hook only the name and run with `-v`. In Objective-C, only a wrong number of them does, and of a C function, frooky checks nothing: a wrong type gives a wrong value.
- **`self` and `_cmd`** aren't parameters. In a C++ method that isn't `static`, `this` is the first one: declare it, e.g. `[void *, this]`.
- **The object that a method is called on** is in the event only by its [`objectId`](./output.md#objectid). To learn e.g. the algorithm of the `Cipher` in `doFinal`, also hook `getInstance` with `returns: { objectId: true }`, and compare the ids.

[All Settings](./hook-files.md#all-settings) lists the settings of a collection, a hook, a parameter and a return value, and [Decoders](./decoders/README.md) says how each type is decoded.

Examples: [Java](./examples/android/java/02_parameters_and_return_values/), [native](./examples/android/native/02_parameters_and_return_values/), [Objective-C](./examples/ios/objc/02_parameters_and_return_values/), [Swift](./examples/ios/swift/02_parameters_and_return_values/)

## General Rules

Which calls does a hook record? frooky records every call that runs the method of the class that you name, also on an object of a subclass that inherits it. A subclass with its own implementation runs other code, so its calls aren't recorded.

For example, an app saves its tokens with these classes. A class can implement `save()` or inherit it, and an interface only declares it:

```java
interface TokenStore { void save(); }
class Cache { public void save() { ... } }
class TokenCache extends Cache implements TokenStore { }
class SecureCache extends TokenCache { public void save() { ... } }
class TokenFile implements TokenStore { public void save() { ... } }
```

```mermaid
classDiagram
    direction BT
    class TokenStore {
        <<interface>>
        save() no code
    }
    class Cache {
        save() implementation
    }
    class TokenCache {
        save() inherited
    }
    class SecureCache {
        save() own implementation
    }
    class TokenFile {
        save() implementation
    }
    TokenCache --|> Cache
    SecureCache --|> TokenCache
    TokenCache ..|> TokenStore
    TokenFile ..|> TokenStore
```

A hook on `save` records the calls on objects of these classes:

| `javaClass`                            | Its `save()`                                                   | `Cache` | `TokenCache` | `SecureCache` | `TokenFile` |
| -------------------------------------- | -------------------------------------------------------------- | :-----: | :----------: | :-----------: | :---------: |
| `Cache`                                | Implementation                                                 |   ✅    |      ✅      |      ❌       |     ❌      |
| `SecureCache`                          | Implementation                                                 |   ❌    |      ❌      |      ✅       |     ❌      |
| `TokenFile`                            | Implementation                                                 |   ❌    |      ❌      |      ❌       |     ✅      |
| `TokenCache`                           | [Inherited](#inherited-methods)                                |   ❌    |      ✅      |      ❌       |     ❌      |
| `TokenStore`                           | [Interface](#interfaces-and-abstract-classes), no code         |   ❌    |      ✅      |      ✅       |     ✅      |
| `Cache` with `includeSubclasses: true` | Implementation, [also those of subclasses](#includesubclasses) |   ✅    |      ✅      |      ✅       |     ❌      |

In Objective-C and Swift, this is the same, e.g. with `objcClass: MyAppCache` and the method `"-save"`, or `swiftType: MyApp.Cache` and `save()`. Their kind of interface is a protocol. The chapter of each language says what is special there: [Java](#java-interfaces-and-abstract-classes), [Objective-C](#objective-c-protocols) and [Swift](#swift-protocols).

**The normal case is a class with its own implementation.** A hook on `Cache` gives these events:

| Call                 | Event                                            |
| -------------------- | ------------------------------------------------ |
| `cache.save()`       | ✅ `javaClass: Cache`                            |
| `tokenCache.save()`  | ✅ `javaClass: Cache`, `objectClass: TokenCache` |
| `secureCache.save()` | ❌ It runs the code of `SecureCache`             |

- **`objectClass` is the class of the object.** It is only in the event if it is another one than `javaClass`, `objcClass` or `swiftType`.
- **The calls that the class makes itself count too,** e.g. `this.save()` in another method of `Cache`, also on an object of `TokenCache`. So do those of a `private` method, which only its own class can call.
- **If `SecureCache.save()` calls `super.save()`,** a hook on `Cache` records this inner call, as it runs the hooked code.
- **Each implementation needs a hook.** So a [wildcard](#wildcards), an interface and `includeSubclasses` can make many: on Android 15, `"*"` on an activity about 600, and `run` of `java.lang.Runnable` about 3,500. You decide how many you want, and frooky warns if one line of a hook file makes more than 100.

### Inherited Methods

If a class only inherits the method, frooky goes up and hooks the closest superclass that has it. It then only records the calls on objects of your class and its subclasses. So a hook on `TokenCache` gives these events:

| Call                 | Event                                                        |
| -------------------- | ------------------------------------------------------------ |
| `tokenCache.save()`  | ✅ `javaClass: TokenCache`, `declaringClass: Cache`          |
| `cache.save()`       | ❌ It runs the same code, but a `Cache` isn't a `TokenCache` |
| `secureCache.save()` | ❌ It runs the code of `SecureCache`                         |

The same with a class of Android:

```yaml
javaClass: android.app.Activity
hooks:
  - getSharedPreferences   # declared by android.content.ContextWrapper
```

This leaves out the calls on a `Service`, which inherits the same method.

**In Java and Swift, a name stands for all overloads that you can call on an object of the class.** These are its own ones, and those of each superclass that no class below it overrides:

```yaml
javaClass: android.widget.EditText
hooks:
  - setText   # one overload of EditText, and four that it inherits from TextView, e.g. setText(CharSequence)
```

A call of `setText(CharSequence)` on a plain `TextView`, e.g. a label, isn't recorded.

- **In the event,** `javaClass`, `objcClass` or `swiftType` is the class that you named, and `declaringClass` the superclass that has the code. If you named a pattern, the first one is the class of the object.
- **The hook still runs for every call.** The others count as filtered in the [hook statistics](./cli.md#hook-statistics). frooky drops them before it decodes anything, but on a method that the whole app uses, this adds up. So a hook on a method of `java.lang.Object` or `NSObject`, e.g. `hashCode` or `-init`, slows the app down. With `params`, frooky only hooks the overload that you need.
- **To record the calls on all objects,** hook the method on the superclass.
- **A static method has no object** by which frooky could tell the calls apart. So it skips an inherited one, with a warning that names the superclass: hook it there. The other overloads are still hooked. Only an inherited class method of Objective-C works.
- **With a wildcard** in the name of the class or the method, frooky finds inherited methods too. To leave them out, filter the output with `jq 'select(.type == "call" and .declaringClass == null)'`.
- **Private methods of a superclass** aren't hooked, as only the superclass can call them: name the superclass for them.

See [`07_inherited_methods.yaml`](./examples/android/java/01_basic_hooking/07_inherited_methods.yaml).

### Interfaces and Abstract Classes

An interface, a protocol and an `abstract` class have no objects of their own. So frooky goes down: a hook on one of them stands for every class below it, also for those that load later. You don't have to know these classes, which are often private ones of the platform:

```yaml
javaClass: javax.net.ssl.X509TrustManager
hooks:
  - checkServerTrusted
```

- **To hook only the classes of the app,** name its package instead of the interface, e.g. `javaClass: org.owasp.mastestapp.**`, or in Objective-C a pattern such as `objcClass: "*MyApp*"`. A [`callerFilter`](./event-filters.md#java-hooks) says where a call comes from, and not which class it reaches.
- **If no class implements the method yet,** the hook is `waiting` until one loads.

A hook on `TokenStore` from the example above gives these events:

| Call                | Event                                                                          |
| ------------------- | ------------------------------------------------------------------------------ |
| `tokenFile.save()`  | ✅ `javaClass: TokenFile`                                                      |
| `tokenCache.save()` | ✅ `javaClass: TokenStore`, `declaringClass: Cache`, `objectClass: TokenCache` |
| `cache.save()`      | ❌ It runs the same code, but a `Cache` isn't a `TokenStore`                   |

**An abstract class can also have methods with code.** frooky treats both kinds alike, so every class below it counts:

```mermaid
classDiagram
    direction BT
    class Account {
        <<abstract>>
        abstract login() no code
        logout() implementation
    }
    class UserAccount {
        login() implementation
        logout() inherited
    }
    class AdminAccount {
        login() implementation
        logout() own implementation
    }
    UserAccount --|> Account
    AdminAccount --|> Account
```

| Hook on `Account` | Call                    | Event                                               |
| ----------------- | ----------------------- | --------------------------------------------------- |
| `login`           | `userAccount.login()`   | ✅ `javaClass: UserAccount`                         |
|                   | `adminAccount.login()`  | ✅ `javaClass: AdminAccount`                        |
| `logout`          | `userAccount.logout()`  | ✅ `javaClass: Account`, `objectClass: UserAccount` |
|                   | `adminAccount.logout()` | ✅ `javaClass: AdminAccount`                        |

In a normal class, the last call would only be recorded with [`includeSubclasses`](#includesubclasses).

**An implementation that calls `super`** has [one event](./event-filters.md#overview), for the outer call. But if an object passes the call on to another one of the same type, each has an event. For example, `getSharedPreferences` of a `Context` has two: an activity passes it on to the `ContextImpl` that it holds. Their `objectId` differs.

Examples: [Java](./examples/android/java/01_basic_hooking/09_interfaces_and_abstract_classes.yaml), [Objective-C](./examples/ios/objc/01_basic_hooking/07_protocols.yaml), [Swift](./examples/ios/swift/01_basic_hooking/09_protocols.yaml)

### `includeSubclasses`

Apps override many methods of Android and iOS, e.g. `onReceivedSslError` of `WebViewClient`, to decide what happens if a certificate is wrong. The call then runs the code of the app, and a hook on `WebViewClient` doesn't record it. In an obfuscated app, you often don't know the name of the app's class, e.g. `a.b.c`. With `includeSubclasses: true`, frooky also hooks the implementations of all subclasses, also of those that load later:

```yaml
javaClass: android.webkit.WebViewClient
includeSubclasses: true
hooks:
  - onReceivedSslError
```

With the classes from [above](#general-rules), a hook on `Cache` then gives these events:

| Call                 | Event                                            | Without the option |
| -------------------- | ------------------------------------------------ | :----------------: |
| `cache.save()`       | ✅ `javaClass: Cache`                            |         ✅         |
| `tokenCache.save()`  | ✅ `javaClass: Cache`, `objectClass: TokenCache` |         ✅         |
| `secureCache.save()` | ✅ `javaClass: SecureCache`                      |         ❌         |

- **Every class then works like an `abstract` one:** it stands for all classes below it. So the option changes nothing for an interface, a protocol or an abstract class.
- **In the event,** `javaClass`, `objcClass` or `swiftType` is the class whose code ran. So you learn the name of the app's class, e.g. `a.b.c`.
- **An implementation that calls `super`** has [one event](./event-filters.md#overview), for the outer call.
- **On `java.lang.Object` and `NSObject`,** frooky skips a hook with this option, as nearly every class extends them.
- **If you know the class or the package of the app,** name it instead: `javaClass: com.example.**` leaves out the classes of Android and of other libraries.

Examples: [Java](./examples/android/java/01_basic_hooking/10_include_subclasses.yaml), [Objective-C](./examples/ios/objc/01_basic_hooking/06_include_subclasses.yaml), [Swift](./examples/ios/swift/01_basic_hooking/10_include_subclasses.yaml)

## Wildcards

A name with a `*` is a pattern. The `*` matches any characters, also none, in the name of a method, a function, a class, a type or a module:

```yaml
hookCollections:
  - javaClass: javax.crypto.Cipher
    hooks:
      - get*      # getInstance, getIV, getParameters, ...
      - "*Final"  # doFinal

  - module: libssl*.so  # libssl.so, libssl3.so, libssl_static.so, ...
    hooks:
      - SSL_read*
```

- **Quotes:** a pattern that starts with a `*` needs them, or YAML rejects the file, e.g. with `found undefined alias`.
- **Methods:** a pattern stands for all methods that the class has, also the [inherited](#inherited-methods) ones. So `"*"` is what an IDE lists after `this.` or `self.` in the class. Only the methods of `java.lang.Object` and `NSObject`, e.g. `hashCode` or `-description`, and the constructors of Java are left out: hook them by their name.
- **Functions:** a pattern only matches exported functions. One that has several names, e.g. `memcpy` and `memmove` in some libraries, is hooked once, under the first one. If a library re-exports a function of another one, e.g. `libSystem.B.dylib` on iOS the `CC_SHA256` of `libcommonCrypto.dylib`, a pattern that matches both hooks it once, in the one that defines it.
- **Classes, types and modules:** a pattern also matches those that load later. If no matching module exports the function, the hook stays `waiting`, without a warning. The names of Java classes differ: a `*` stands for at least one character and no dot, and classes of Android itself have to be loaded already, see [Class Wildcards](#class-wildcards).
- **`params` and `returns`** apply to every match. In Java and Swift, frooky then only hooks the methods that have this overload. In native and Objective-C hooks, use them only for functions or methods with the same parameters.
- **A pattern** takes [longer to install](./performance.md#wildcards) than a name, and a broad one can match functions that the app calls all the time.

Examples: Java [methods](./examples/android/java/01_basic_hooking/05_method_wildcards.yaml) and [classes](./examples/android/java/01_basic_hooking/06_class_wildcards.yaml), native [functions](./examples/android/native/01_basic_hooking/03_symbol_wildcards.yaml) and [modules](./examples/android/native/01_basic_hooking/04_module_wildcards.yaml), Objective-C [methods](./examples/ios/objc/01_basic_hooking/03_selector_wildcards.yaml) and [classes](./examples/ios/objc/01_basic_hooking/04_class_wildcards.yaml), Swift [methods](./examples/ios/swift/01_basic_hooking/05_method_wildcards.yaml) and [types](./examples/ios/swift/01_basic_hooking/06_type_wildcards.yaml)

## Java Hooks

What applies to all languages is in the [chapters above](#structure).

```yaml
javaClass: android.webkit.WebView
hooks:
  - $init     # every constructor
  - loadUrl   # loadUrl(String) and loadUrl(String, Map)
```

- **A class** is written with its package and dots. frooky rejects a hook file with `com/example/Session` or `Lcom/example/Session;`.
- **A nested class** is written with a `.`, as in the API reference: `android.content.ClipData.Item`. At runtime, its name has a `$`, which frooky tries for each dot after a capitalized name. A class inside one with a lowercase name, e.g. in an app minified with R8, needs the `$`: `a.b$c`.
- **Kotlin code** is hooked as the Java code that the compiler makes of it, see [Kotlin Functions](#kotlin-functions).

See the [examples](./examples/android/java/01_basic_hooking/), [Decoders for Java Hooks](./decoders/java.md) and [Under the Hood: Java Hooks](./under-the-hood/java.md).

### Java Types

Write the types in `params` as in Java, e.g. `int`, `String...` or `ClipData.Item`. In YAML, an array needs quotes: `"byte[]"`.

- **The package can be left out:** `String` is `java.lang.String`. If a type then fits several overloads, e.g. `Date` for `java.util.Date` and `java.sql.Date`, frooky skips the hook with a warning that lists them. `javaClass`, `classLoader`, and the `class` of `constant` and `bitmask` always need the package.
- **Type arguments have to be left out:** `List`, not `List<String>`.
- **Types from a Frida script work too:** `"[B"` is `byte[]`, `"[Ljava.lang.String;"` is `String[]`, and `ClipData$Item` is `ClipData.Item`. The [events](./output.md#java-types-in-events) show all of them as in Java, unless you use `--frida-types`.

Examples: [overloads](./examples/android/java/01_basic_hooking/02_select_overloads.yaml), [types of Frida](./examples/android/java/01_basic_hooking/08_frida_syntax.yaml)

### Kotlin Functions

A hook on Kotlin code uses the names and types that it has in Java:

| In Kotlin                              | In the hook file                                                            |
| -------------------------------------- | --------------------------------------------------------------------------- |
| A function outside a class, `Utils.kt` | `javaClass: com.example.UtilsKt`                                            |
| A function of a `companion object`     | `javaClass: com.example.Api.Companion`                                      |
| A property `token`                     | `getToken`, and for a `var` also `setToken`                                 |
| `Int`, `ByteArray`                     | `int`, `"byte[]"`                                                           |
| `fun login(id: UserId)`, a value class | `login`, and in `params` the type that the value class holds, e.g. `String` |
| `internal fun sign(data: String)`      | `sign`                                                                      |
| `suspend fun loadToken(user: String)`  | `loadToken`, and in `params` `[String, user]`, as in Kotlin                 |

- **A function with a value class** gets a hash at the end of its name, e.g. `login-a1B2c3D`. The name without the hash stands for it too, next to the other overloads. The event has the full name, and shows the value that the class holds.
- **With `params`,** a method with exactly this name comes first. Then come `internal` functions. If only functions with a hash fit, all of them are hooked: write the full name for a single one.
- **An `internal` function** of a class gets the name of its module at the end, e.g. `sign$app`, or `sign$app_release` with older build tools. The name without it stands for it too.
- **Unsigned numbers** are value classes, and the event shows the `int` or `long` that they hold. So a `UInt` above 2,147,483,647 is negative, e.g. `-294967296` for `4000000000`.
- **A `suspend` function** has one more parameter at the end, a `kotlin.coroutines.Continuation`. If you leave it out in `params`, the event doesn't show it.
- **A `suspend` function that has to wait** is recorded when its result is there, with the `timestamp` of this moment. `returnFilter`, `set` and `out` parameters work on the result. A failure is an [`exception`](./output.md#exceptions).
- **`COROUTINE_SUSPENDED` as the `returnValue`** means that frooky didn't see the result: the function still waited when frooky stopped or the hook was removed, or the app is minified.
- **In an app minified with R8,** the classes of Kotlin usually have other names, so frooky doesn't recognize a `suspend` function. Leave out `params`, or also write the last parameter with its name in the app, e.g. `zn`. A result that comes later isn't recorded. If the function has more to do after it waited, this is a second event, with the result, but with `null` or `0` for the arguments.
- **An `inline` function** isn't called by Kotlin code, which has a copy of it. A hook doesn't record it.

Example: [`11_kotlin_functions.yaml`](./examples/android/java/01_basic_hooking/11_kotlin_functions.yaml)

### Java Interfaces and Abstract Classes

The [general rules](#interfaces-and-abstract-classes) hold for both, and also for the private classes of Android that implement them:

- **Interfaces of Android** are e.g. `X509TrustManager`, `HostnameVerifier` and `SharedPreferences`. The classes that implement them often have no documentation, e.g. `android.app.SharedPreferencesImpl`.
- **Abstract classes of Android** are e.g. `MessageDigest`, `WebSettings` and `HttpsURLConnection`. An app gets its `HttpsURLConnection` as an object of the private class `HttpsURLConnectionImpl`. A hook on `setHostnameVerifier` of the public class `javax.net.ssl.HttpsURLConnection` finds it there.
- **Implementations that an app creates at runtime** with `java.lang.reflect.Proxy`, e.g. for an API interface of Retrofit, are in no file, so frooky doesn't find them. Hook `invoke` of `java.lang.reflect.InvocationHandler` instead: its arguments are the called method and its arguments.
- **If frooky can't read the classes of a file,** e.g. because the app has overwritten its header in memory, it warns, and doesn't find the implementations in it. Hook them by their own names.
- **Constructors and `static` and `private` methods** can't be overridden, so [`includeSubclasses`](#includesubclasses) changes nothing for them.
- **For an overload that a class [inherits](#inherited-methods),** write the types in `params` as the class declares them that has it, e.g. `java.lang.Object` twice for the `put` of a class that extends `java.util.HashMap`.

**A `default` method** has its code in the interface itself, here `refresh()`:

```mermaid
classDiagram
    direction BT
    class TokenStore {
        <<interface>>
        save() no code
        refresh() default implementation
    }
    class TokenCache {
        save() implementation
        refresh() inherited
    }
    class TokenFile {
        save() implementation
        refresh() own implementation
    }
    TokenCache ..|> TokenStore
    TokenFile ..|> TokenStore
```

| Hook on `refresh` of `TokenStore` | Event                                                            |
| --------------------------------- | ---------------------------------------------------------------- |
| `tokenFile.refresh()`             | ✅ `javaClass: TokenFile`                                        |
| `tokenCache.refresh()`            | ❌ It runs the `default` implementation, which frooky can't hook |

frooky warns about it. To see the other calls, hook a method that the `default` one calls.

See [`09_interfaces_and_abstract_classes.yaml`](./examples/android/java/01_basic_hooking/09_interfaces_and_abstract_classes.yaml).

### Class Wildcards

| Wildcard | Matches                            | Example                                                                                                                              |
| -------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `*`      | At least one character, but no dot | `org.owasp.*.HttpClient`, `org.owasp.net.*Client`                                                                                    |
| `**`     | Any number of packages, also none  | `org.owasp.**.HttpClient` also matches `org.owasp.HttpClient`. `android.**` matches the loaded classes in `android` and its packages |

- **Classes of the app** are all hooked, also those that it hasn't used yet, and those of class loaders that it creates later.
- **Classes of Android** are only hooked if they are loaded at [`targetReady`](./hook-installation-timing.md#targetready), or when frooky attaches. Hook another one by its exact name.
- **Nested classes** match too: `android.content.*` also hooks `android.content.ClipData.Item`, and `android.content.ClipData.*` only the classes in `ClipData`.
- **Anonymous classes,** e.g. `MastgTest$1`, match `org.owasp.mastestapp.*`, but not `org.owasp.mastestapp.MastgTest.*`. Write `org.owasp.mastestapp.MastgTest$*` for them.

### Class Loaders

frooky looks for a class in all class loaders of the app, also in those that it creates later, e.g. for a plugin. Only add `classLoader` in two cases:

- **A class loader defines its classes itself,** i.e. it extends `ClassLoader` directly and calls e.g. `DexFile.loadClass()`. frooky doesn't see its classes otherwise.
- **Several class loaders have the class.** frooky otherwise hooks the first one that it finds, usually the app's.

```yaml
javaClass: org.owasp.mastestapp.PluginGreeter
classLoader: org.owasp.mastestapp.PluginClassLoader
hooks:
  - greet
```

frooky then hooks the class, or with a wildcard every class that matches, when an instance of this class loader loads it, before the app gets it.

See [`04_custom_class_loaders.yaml`](./examples/android/java/01_basic_hooking/04_custom_class_loaders.yaml).

### Limits of Java Hooks

- **Short methods:** Android copies short methods into the methods that call them when it compiles code. A hook on the short method doesn't record these calls, and frooky can't notice it:
  - **Classes of Android** are compiled before the app starts, so this happens from the start. For example, `Intent.putExtra()` has a copy of `Bundle.putString()`, so a hook on `putString` doesn't record the calls of `putExtra`.
  - **Classes of the app** can be compiled while it runs, if a method runs often. A hook that is installed after that misses calls.
  - **If calls are missing,** hook the longer method, e.g. `putExtra`. Or run frooky with [`--deoptimize-java`](./cli.md#java-without-compiled-code), which makes the app slower. Don't use `Java.deoptimizeBootImage()` in a script for this: it can remove hooks on classes of Android that frooky has already installed.
- **Deep recursion:** a hooked method that is called near the end of a thread's stack can crash the app, where the call without a hook would still fit. Don't hook a method that the app calls recursively and very deeply.
- **Very large arrays of objects:** a call that passes more than about 50,000 objects in an array, e.g. an `Object[]`, to a hooked method ends the app. Frida's Java bridge makes a reference to each of them, and Android allows 51,200.
- **Static initializers:** a hook runs the static initializer of its class when it is installed, which can be earlier than the app would. A class wildcard runs those of all classes that it matches. Those of [subclasses and implementations](#interfaces-and-abstract-classes) only run when the app uses them.

## Native Hooks

What applies to all languages is in the [chapters above](#structure).

```yaml
module: libssl.so
hooks:
  - SSL_new
  - SSL_free
```

- **`module`** is the file name of a library, without its path, e.g. `libssl.so`. On iOS, it is e.g. `libsystem_c.dylib`, a framework such as `Security`, or the main binary of the app.
- **`symbol`** is the exported name of a function, in C++ the mangled one. A function without one is hooked by its [offset](#functions-that-arent-exported).
- **If several modules have the same name,** frooky hooks the symbol in each of them, also in one that loads later. On Android, for example, the system and Java's crypto (Conscrypt) each have a `libcrypto.so`, and an app can ship another one.
- **A function that the module only links** belongs to another library, e.g. `malloc` to `libc.so`. frooky skips the hook with a warning that names this library or, if the module loads later, only says that the symbol doesn't exist. Hook it there, with a [`callerFilter`](./event-filters.md#native-objective-c-and-swift-hooks) for the calls of your module.

See the examples for [Android](./examples/android/native/01_basic_hooking/) and [iOS](./examples/ios/native/01_basic_hooking/), [Decoders for Native Hooks](./decoders/native.md) and [Under the Hood: Native Hooks](./under-the-hood/native.md).

### Known Functions

frooky knows the parameters and return values of [common C functions](./known-functions.md), e.g. of the C library, OpenSSL and SQLite. Their name is enough, also if a [wildcard](#wildcards) matches it:

```yaml
module: libc.so
hooks:
  - open
  - connect
```

| Call      | Arguments in the event                                            | Return value in the event                                              |
| --------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `open`    | `path: "/data/.../token.txt"`, `flags: ["O_RDONLY", "O_CLOEXEC"]` | `"value": { "fd": 42, "path": "/data/.../token.txt" }`                 |
| `connect` | `fd: { "fd": 57, ... }`, `addr: "192.0.2.1:443"`, `addrlen: 16`   | `"value": -1, "errno": { "number": 111, "name": "ECONNREFUSED", ... }` |

- **Your declaration wins, and frooky fills in the rest.** A hook with only `params` still has the return value and its [`errno`](./decoders/settings.md#errno-add-the-error-code-of-a-failed-call), and one with only `returns` still has all arguments. With both, only your declaration counts: `params: []` and `returns: void` record just the calls.
- **Settings apply to them too,** e.g. `[SSL_write, { byteFormat: hex }]`. For a setting of one argument, declare the `params` up to it. The event then only has these:

  ```yaml
  module: libc.so
  hooks:
    - symbol: unlink
      params:
        - [const char *, path, { argFilter: { startsWith: /data/ } }]
  ```

- **A call that never returns,** e.g. an `execve` that succeeds, has no event, as frooky waits for the return value. With `returns: void` and only `in` parameters, it is recorded when the function is entered. The event can still be lost if the call ends or replaces the process, see [Calls Without an Event](./output.md#calls-without-an-event).

### C Functions

A compiled C function doesn't have the types of its parameters. So the event of one that frooky doesn't know only says that it was called. To see its values, copy the types from the header or the documentation, e.g. of [OpenSSL](https://docs.openssl.org/master/man3/PKCS5_PBKDF2_HMAC/):

```c
int PKCS5_PBKDF2_HMAC(const char *pass, int passlen,
                      const unsigned char *salt, int saltlen, int iter,
                      const EVP_MD *digest,
                      int keylen, unsigned char *out);
```

```yaml
module: libcrypto.so
hooks:
  - symbol: PKCS5_PBKDF2_HMAC
    params:
      - [const char *, pass, { slice: { length: passlen } }]
      - [int, passlen]
      - [const unsigned char *, salt, { slice: { length: saltlen } }]
      - [int, saltlen]
      - [int, iter]
      - [const EVP_MD *, digest]
      - [int, keylen]
      - [unsigned char *, out, { direction: out, slice: { length: keylen }, decoder: hex }]
    returns: int
```

- **A buffer** needs a [`slice`](./decoders/settings.md#slice-decode-only-the-part-with-the-data) with its length, and [`direction: out`](./decoders/settings.md#direction-declare-the-time-of-decoding) if the function fills it.
- **A type with a comma** needs quotes, or YAML splits it, e.g. the type of a callback: `["int (*)(int, X509_STORE_CTX *)", callback]`. The event has the address of the function.
- **Names of types and structs** that only a library has go into [`types`](./decoders/README.md#types-decode-all-values-of-a-type).
- **Optional arguments** (`...`), e.g. the `mode` of [`open`](https://www.man7.org/linux/man-pages/man2/open.2.html), can be declared like the others on Android. frooky can't know whether the caller passed them, but the other arguments tell: `mode` only counts if `flags` has `O_CREAT` or `O_TMPFILE`. On iOS, leave them out, as frooky would show a wrong value.

### Functions That Aren't Exported

A function that the module doesn't export, e.g. a `static` C function, is hooked by its `offset` from the start of the module:

```yaml
module: libfoo.so
hooks:
  - offset: 0x1a2b4
    params:
      - [const uint8_t *, input, { slice: { length: len } }]
      - [size_t, len]
    returns: int
```

The offset is the address in your disassembler, minus the image base at which it loads the module:

| Disassembler                        |  Image base   | Function shown at | `offset`  |
| ----------------------------------- | :-----------: | :---------------: | :-------: |
| IDA, a `.so`                        |     `0x0`     |     `0x1a2b4`     | `0x1a2b4` |
| Ghidra, a `.so`                     |  `0x100000`   |    `0x11a2b4`     | `0x1a2b4` |
| Most, the main binary of an iOS app | `0x100000000` |   `0x10001a2b4`   | `0x1a2b4` |

Ghidra shows the image base in _Window → Memory Map_, where you can also set it to `0`. For an iOS binary, `otool -l` shows it as the `vmaddr` of the segment `__TEXT`. Check that of other tools before you copy an address.

- **Write it as a number,** or as text of `0x` and hex digits, e.g. `"0x000000000001A2B4"`. A number without `0x` is decimal, also with leading zeros.
- **Use the virtual address,** not the position in the file that a hex editor shows. They often differ.
- **An offset only fits one build and one ABI,** so it needs the exact name of the module. After an app update, or for the `arm64-v8a` and `x86_64` copies of a library, it differs.
- **If several modules have the same name,** frooky hooks only the first one that it finds, e.g. the `libcrypto.so` of the system and not that of the app. It only warns, with the path of the one it hooked, if both are loaded by then.
- **frooky can't detect a wrong function.** It only skips an offset that is outside the module or not in code.
- **The Swift functions of a stripped iOS app** can be hooked like this too. frooky reads their arguments as C values, e.g. an `Int` as a `long`. A `String` takes two parameters, e.g. two `uint64_t`, and isn't shown as text. See [`04_offsets.yaml`](./examples/ios/swift/08_stripped_apps/04_offsets.yaml).

See [`02_hook_by_offset.yaml`](./examples/android/native/01_basic_hooking/02_hook_by_offset.yaml).

## Objective-C Hooks

What applies to all languages is in the [chapters above](#structure).

A method is written as in Apple's documentation: its selector, with a `-` for an instance method or a `+` for a class method, also with a space after it. It needs quotes, as YAML reads a `:` at the end as the key of a map:

```yaml
objcClass: NSString
hooks:
  - "+stringWithUTF8String:"
  - method: "-writeToFile:atomically:encoding:error:"
    params:
      - [NSString *, path]
      - [BOOL, useAuxiliaryFile]
      - [NSStringEncoding, enc]
      - [NSError **, error, { direction: out }]
```

- **Without `-` or `+`,** frooky hooks both methods if the class has both. If it inherits both, frooky hooks the instance method.
- **A wrong type in `params`** can give a wrong value, but doesn't change the call. frooky warns if the value is passed in another kind of register, e.g. about an `int` for a `double`.
- **A block** is declared as in the header, in quotes, or as [`block`](./decoders/objc.md#the-class-at-runtime-decides), e.g. `["void (^)(BOOL, NSError *)", reply]` or `[block, reply]`.
- **A class that the app registers itself,** e.g. with `objc_allocateClassPair`, belongs to no module. frooky finds it if it exists when frooky loads the hook file. A later one is only found by its exact name, when the app next loads a module.

- **A private method** doesn't exist in Objective-C. By convention, its name starts with `_`. So a pattern leaves out those of a superclass, and only their exact name finds them.

See the [examples](./examples/ios/objc/01_basic_hooking/), [Decoders for Objective-C Hooks](./decoders/objc.md) and [Under the Hood: Objective-C Hooks](./under-the-hood/objc.md).

### Objective-C Protocols

A protocol is the interface of Objective-C. A hook on it records the method in [each class that implements it](#interfaces-and-abstract-classes), also in a class of Swift. For example, iOS asks an object of the app whether it trusts a server. You only name the protocol, and not the class of the app:

```yaml
objcClass: NSURLSessionDelegate
hooks:
  - "-URLSession:didReceiveChallenge:completionHandler:"
```

In the event, `objcClass` is the class whose code ran, e.g. `MyApp.ApiSession`.

- **Use the name of Objective-C,** also if the app is written in Swift, where this protocol is called `URLSessionDelegate`. It also works in a [stripped app](#stripped-apps), as iOS itself needs these names.
- **An optional method** is hooked in the classes that have it.
- **A class has to declare the protocol,** or extend one that does. To find a class that only has the method, name the classes of the app with a pattern, e.g. `objcClass: "*MyApp*"`. It also matches nested and private Swift classes, whose mangled names contain the name of the app.
- **A class and a protocol can have the same name,** and frooky then hooks both. For example, iOS also has a private class `NSURLSessionDelegate`. Only `NSObject` always is the class.
- **A wildcard** in the name of the class doesn't stand for a protocol. In the name of the method, it stands for those that the protocol declares.

See [`07_protocols.yaml`](./examples/ios/objc/01_basic_hooking/07_protocols.yaml).

### Abstract Classes of Apple

Objective-C has no `abstract`, but many classes of Apple work like an [abstract class](#interfaces-and-abstract-classes). What an app gets as an `NSData`, for example, is always an object of a private subclass such as `_NSInlineData`:

```mermaid
classDiagram
    direction BT
    class NSData {
        -length abstract
        -writeToFile:atomically: implementation
    }
    class _NSInlineData {
        <<private>>
        -length implementation
        -writeToFile:atomically: inherited
    }
    _NSInlineData --|> NSData
```

| Hook on `NSData`           | Call                                     | Event                                                |
| -------------------------- | ---------------------------------------- | ---------------------------------------------------- |
| `-length`                  | `[data length]`                          | ✅ `objcClass: _NSInlineData`                        |
| `-writeToFile:atomically:` | `[data writeToFile:path atomically:YES]` | ✅ `objcClass: NSData`, `objectClass: _NSInlineData` |

frooky recognizes these classes by itself, e.g. `NSString`, `NSArray`, `NSDictionary`, `NSNumber`, `NSDate`, `NSFileHandle`, `NSInputStream` and `UIColor`. For a few others, you need [`includeSubclasses: true`](#includesubclasses). **So add it if a hook on a class of iOS records nothing,** e.g. for `UIPasteboard`, whose objects are of the private class `_UIConcretePasteboard`:

```yaml
objcClass: UIPasteboard
includeSubclasses: true
hooks:
  - "-setString:"
```

- **Classes that only Apple's documentation calls abstract,** e.g. `NSCoder`, `NSOperation` and `NSURLProtocol`, are normal ones for iOS. To hook what their subclasses do, add `includeSubclasses: true` too.
- **A method that a class only declares,** and leaves to its subclasses, needs no option. frooky finds it there by its exact name.
- **The tasks of an `NSURLSession`** are objects of `NSURLSessionTask`, but not of `NSURLSessionDataTask`, although Apple's documentation says so. So hook `-resume` on `NSURLSessionTask`.

See [`05_abstract_classes.yaml`](./examples/ios/objc/01_basic_hooking/05_abstract_classes.yaml).

### Swift Classes

A Swift class that extends `NSObject` is an Objective-C class too, with its `@objc` methods, also in a [stripped app](#stripped-apps):

- **Name:** `<Module>.<Class>`, e.g. `MASTestApp.MastgSession`, or the name in `@objc(Name)`. The mangled name from the binary, e.g. `_TtC10MASTestApp12MastgSession`, works too, and is the only one of a nested, private or generic class.
- **Method:** its selector, e.g. `-loginWithUser:password:` for `login(user:password:)`. A pattern such as `"-login*"` finds it too.
- **Recorded calls:** only those through the Objective-C runtime, e.g. from `NotificationCenter`, a selector or Objective-C code. Swift code calls the method directly, unless it is `@objc dynamic`.

See [`03_objc_methods.yaml`](./examples/ios/swift/08_stripped_apps/03_objc_methods.yaml).

### Limits of Objective-C Hooks

- **Methods with the same code:** the linker of a release build can fold methods with the same machine code into one. The hook then records the calls of all of them, as calls of the hooked method, except on an iPhone without a jailbreak. frooky warns if they are of the same class.
- **Variadic methods,** e.g. `+stringWithFormat:`, only show their fixed arguments. On an iPhone without a jailbreak, a hooked one gets at most 64 variable arguments, so don't hook a method that the app calls with more.

## Swift Hooks (Preview)

> [!WARNING]
> Swift support is a **preview**, as it builds on [`frida-swift-bridge`](https://github.com/frida/frida-swift-bridge) `4.0.0-preview.1`, which is a preview itself: expect hooks that don't install, missing or wrong events, and changes to the format below.

What applies to all languages is in the [chapters above](#structure).

```yaml
swiftType: Foundation.URL
hooks:
  - init(string:)
  - appendingPathComponent
```

`swiftType` is a class, a struct, an enum or a [protocol](#swift-protocols) of Swift. You don't have to know which, the event says it. A class or a protocol of Objective-C, e.g. `URLSession`, isn't found: hook `NSURLSession` with an [Objective-C hook](#objective-c-hooks).

| `swiftType`              | Hooks                                                                      |
| ------------------------ | -------------------------------------------------------------------------- |
| `MyApp.LoginViewModel`   | The type `LoginViewModel` of the module `MyApp`                            |
| `LoginViewModel`         | All types of this name, in every module that is loaded                     |
| `CryptoKit.Insecure.MD5` | The type `MD5` nested in `Insecure`. `Insecure.MD5` and `MD5` match it too |

A method can be an instance, `static`, `class` or `final` method, or an initializer, but not a property, e.g. `httpBody`:

| Method                                   | Hooks                                                       |
| ---------------------------------------- | ----------------------------------------------------------- |
| `authenticate`                           | Every overload of `authenticate`                            |
| `authenticate(user:password:)`           | The overload with the argument labels `user` and `password` |
| `passString(_:)`                         | The overload with one argument without a label              |
| `logout()`                               | The overload without arguments                              |
| `$s10Foundation3URLV6stringACSgSSh_tcfC` | The method of this mangled symbol, here `URL.init(string:)` |

- **A mangled symbol** comes from a disassembler, or from the `symbol` of an event. It starts with `$s` (Swift 5), `$S` (4.2) or `_T0` (4), and you can leave out the additional `_` that symbol tables put in front of it. `swift demangle '<symbol>'` on a Mac shows its method, which has to be one of the `swiftType`.
- **A method that another module adds in an extension,** e.g. your app to `URL`, is only found by its mangled symbol. A method in an extension with a `where` clause is never found, whichever module has it.
- **A struct or an enum** can't extend another one, so a hook on it means its own methods, and those that it gets from a [protocol](#swift-protocols).
- **A class [inherits](#inherited-methods) methods** from other Swift classes, but no initializers. For a method that it inherits from Objective-C, e.g. from `UIViewController`, declare an [Objective-C hook](#swift-classes).
- **A property** can't be hooked in Swift. One of an Objective-C class can, with an [Objective-C hook](#objective-c-hooks) on its getter or setter, e.g. `-biometryType` or `-setLocalizedReason:` of `LAContext`.
- **A type in an extension** has the name of the extended type, e.g. `Foundation.URL.DeepLink` if your app adds `DeepLink` to `URL`.
- **`private` types** have a name like any other. If several types have the same full name, as private ones in two files can, frooky skips the methods with such a type and warns.

See the [examples](./examples/ios/swift/01_basic_hooking/), [Decoders for Swift Hooks](./decoders/swift.md) and [Under the Hood: Swift Hooks](./under-the-hood/swift.md).

### Swift Types

The types in `params` only select the overload, e.g. if several have the same labels. They don't change how a value is decoded:

```yaml
swiftType: Foundation.Data
hooks:
  # init?(base64Encoded base64String: String, options: Data.Base64DecodingOptions = [])
  # and not the overload that takes the base64 text as Data
  - method: init(base64Encoded:options:)
    params:
      - [String, text]
      - [Data.Base64DecodingOptions, options]
    returns: { decoder: string }
```

- **Write a type as in Swift's documentation,** with or without its module: `String`, `"[Int]"`, `"Int?"`, `inout Int`, `Data.WritingOptions`. A type from C or Objective-C can also have its name there, e.g. `NSDataWritingOptions`. A class that Swift names without `NS` needs it: `NSURLSession`, not `URLSession`.
- **Quote an array, a dictionary and an Optional:** YAML reads `[Int]` as a list, and some YAML parsers reject the `?` inside `[...]`.
- **Type aliases** aren't resolved, e.g. `NSErrorPointer`, except for `TimeInterval`.
- **A generic parameter** of the method fits every type.
- **An `inout` argument** is decoded on entry and on return, unless it has a `direction`.
- **An `async` method** is recorded when it completes.

If no overload fits, the warning lists the types that the methods take.

### Swift Protocols

A protocol of Swift works like an [interface](#interfaces-and-abstract-classes), but a struct or an enum can implement it too, and it can have code itself, in an `extension`. In this example, this is `refresh()`:

```swift
protocol TokenStore { func save(); func refresh() }
extension TokenStore { func refresh() { ... } }
class Cache { func save() { ... } }
class TokenCache: Cache, TokenStore { }
struct TokenFile: TokenStore { func save() { ... }; func refresh() { ... } }
```

```mermaid
classDiagram
    direction BT
    class TokenStore {
        <<protocol>>
        save() no code
        refresh() implementation
    }
    class Cache {
        save() implementation
    }
    class TokenCache {
        save() inherited
        refresh() inherited
    }
    class TokenFile {
        <<struct>>
        save() implementation
        refresh() own implementation
    }
    TokenCache --|> Cache
    TokenCache ..|> TokenStore
    TokenFile ..|> TokenStore
```

| Hook                        | Call                   | Event                                                                          |
| --------------------------- | ---------------------- | ------------------------------------------------------------------------------ |
| `save()` of `TokenStore`    | `tokenFile.save()`     | ✅ `swiftType: TokenFile`                                                      |
|                             | `tokenCache.save()`    | ✅ `swiftType: TokenStore`, `declaringClass: Cache`, `objectClass: TokenCache` |
|                             | `cache.save()`         | ❌ It runs the same code, but a `Cache` isn't a `TokenStore`                   |
| `refresh()` of `TokenStore` | `tokenFile.refresh()`  | ✅ `swiftType: TokenFile`                                                      |
|                             | `tokenCache.refresh()` | ✅ `swiftType: TokenStore`, `objectClass: TokenCache`                          |
| `refresh()` of `TokenCache` | `tokenCache.refresh()` | ✅ `swiftType: TokenCache`, `declaringClass: TokenStore`                       |

So a hook on `finalize()` of the protocol `CryptoKit.HashFunction` records every hash function of CryptoKit, and one on `hash(data:)` of `CryptoKit.SHA256` works although the code is in this protocol.

- **In a release build,** the compiler can copy the code of a protocol into the app. Then hook the functions that it calls, e.g. `update(bufferPointer:)` and `finalize()` instead of `hash(data:)`.
- **In a [stripped app](#stripped-apps),** frooky doesn't find the methods of a protocol that the app declares itself. It warns about the types of the app that it leaves out.
- **A wildcard** in the name of the type doesn't stand for a protocol, and finds no code of one. In the name of the method, it stands for those that the protocol declares.
- **Thousands of types implement a protocol such as `Swift.Encodable`.** A hook on its `encode(to:)` becomes about 8,300, and the app waits more than a minute for them. Name the types of the app instead, e.g. `swiftType: "MyApp.*"`.
- **An initializer** in an extension of a protocol isn't found.
- **A protocol of Objective-C,** e.g. `URLSessionDelegate`, needs an [Objective-C hook](#objective-c-protocols).

See [`09_protocols.yaml`](./examples/ios/swift/01_basic_hooking/09_protocols.yaml).

### Stripped Apps

In a stripped app, e.g. a release build, the app's own Swift methods have no symbols. frooky then finds them neither by name nor by symbol, and warns. [Release Builds](./ios.md#release-builds) lists the hooks that still work.

One kind of the app's own methods is still found by name: those that a Swift protocol of Apple's declares, e.g. `encode(to:)` of `Encodable`. This hook records which types of the app are encoded, e.g. to send them as JSON:

```yaml
swiftType: MyApp.*
hooks:
  - encode(to:)
```

- **Only calls through the protocol are recorded,** e.g. those of `JSONEncoder`. A call that the app makes directly on the type can be missing.
- **The event has no `symbol`.**
- **Not found** are generic methods, properties, and the initializers of classes, e.g. `init(from:)`. Those of structs and enums are found.

See [`06_protocol_methods.yaml`](./examples/ios/swift/08_stripped_apps/06_protocol_methods.yaml).

### Limits of Swift Hooks

- **Skipped with a warning** are methods with a signature or a type that `frida-swift-bridge` doesn't support:
  - a generic method with a same-type `where` clause, e.g. `where A.ParseOutput == Foundation.URL`
  - parameter packs (`repeat each T`)
  - noncopyable types (`~Copyable`)
  - an `async` method or one with generic values, if it also has an enum or option set of C, e.g. `Data.WritingOptions`
- **Methods with the same code** can be one function, as in [Objective-C](#limits-of-objective-c-hooks). frooky only warns if you hook two of them.
- **In a release build,** the compiler can change the parameters of the app's own functions if it sees all of their callers. How frooky decodes such a call isn't tested.
