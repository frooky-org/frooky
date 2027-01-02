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

- **The short form is a complete hook,** which records all arguments and the return value. Only a [C function](#c-functions) that frooky doesn't [know](#known-functions) needs more.
- **A hook waits for a class or module that loads later,** see [When frooky Installs Each Hook](./hook-installation-timing.md#when-frooky-installs-each-hook). One that can't be installed is skipped with a warning, e.g. because the method doesn't exist or is [blocked](./app-stability.md#blocked-functions). An iPhone without a jailbreak has [more limits](./ios.md#limits-without-a-jailbreak).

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

- **With `params`, each overload needs its own hook:** the example doesn't record the `encodeToString` with four parameters. To see the types of all overloads in Java, hook only the name and run with `-v`.
- **frooky doesn't notice every wrong type.** In Java and Swift, it skips a hook whose `params` fit no overload, with a warning. In Objective-C, it only checks the number of parameters, and in C nothing: a wrong type then gives a wrong value.
- **The object of a call** is no parameter: the event has its [`objectId`](./output.md#objectid). To learn e.g. the algorithm of the `Cipher` in `doFinal`, also hook `getInstance` with `returns: { objectId: true }`, and compare the ids. Only a C++ method that isn't `static` has it as the first parameter: declare it, e.g. `[void *, this]`.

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

- **`javaClass` is the class in the hook file,** and in the other languages `objcClass` or `swiftType`. [`objectClass`](./output.md#objectclass) is the class of the object, and only in the event if it is another one.
- **Every call that runs the code counts,** also a `this.save()` of the class itself, and the `super.save()` of `SecureCache`.
- **Each implementation needs a hook of its own.** So a [wildcard](#wildcards), an interface and `includeSubclasses` can make many: on Android 15, `"*"` on an activity about 600, and `run` of `java.lang.Runnable` about 3,500. frooky warns if one line of a hook file makes more than 100.

### Inherited Methods

If a class only inherits the method, frooky goes up and hooks the closest superclass that has it. It then only records the calls on objects of your class and its subclasses. So a hook on `TokenCache` gives these events:

| Call                 | Event                                                        |
| -------------------- | ------------------------------------------------------------ |
| `tokenCache.save()`  | ✅ `javaClass: TokenCache`                                   |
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

- **The event doesn't show which superclass has the code,** here `Cache`. The [`hook`](./output.md#hook) record does, as `implementingClass`.
- **To record the calls on all objects,** hook the method on the superclass. This is also the only way for a `private` method, and for an inherited `static` one: frooky skips it with a warning, as it has no object by which the calls could be told apart. Only an inherited class method of Objective-C works.
- **The hook still runs for every call,** also on other objects. frooky drops those before it decodes anything, and counts them as filtered in the [hook statistics](./cli.md#hook-statistics). On a method that the whole app uses, e.g. `hashCode` of `java.lang.Object` or `-init` of `NSObject`, this slows the app down.

See [`07_inherited_methods.yaml`](./examples/android/java/01_basic_hooking/07_inherited_methods.yaml).

### Interfaces and Abstract Classes

An interface, a protocol and an `abstract` class have no objects of their own. So frooky goes down: a hook on one of them stands for every class below it, also for those that load later. You don't have to know these classes, which are often private ones of the platform:

```yaml
javaClass: javax.net.ssl.X509TrustManager
hooks:
  - checkServerTrusted
```

If no class implements the method yet, the hook is `waiting` until one loads. To hook only the classes of the app, name its package instead of the interface, e.g. `javaClass: org.owasp.mastestapp.**`, or in Objective-C a pattern such as `objcClass: "*MyApp*"`. A [`callerFilter`](./event-filters.md#the-caller-and-the-called-class) says where a call comes from, and not which class it reaches.

A hook on `TokenStore` from the example above gives these events:

| Call                | Event                                                        |
| ------------------- | ------------------------------------------------------------ |
| `tokenFile.save()`  | ✅ `javaClass: TokenStore`, `objectClass: TokenFile`         |
| `tokenCache.save()` | ✅ `javaClass: TokenStore`, `objectClass: TokenCache`        |
| `cache.save()`      | ❌ It runs the same code, but a `Cache` isn't a `TokenStore` |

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

| Hook on `Account` | Call                    | Event                                                |
| ----------------- | ----------------------- | ---------------------------------------------------- |
| `login`           | `userAccount.login()`   | ✅ `javaClass: Account`, `objectClass: UserAccount`  |
|                   | `adminAccount.login()`  | ✅ `javaClass: Account`, `objectClass: AdminAccount` |
| `logout`          | `userAccount.logout()`  | ✅ `javaClass: Account`, `objectClass: UserAccount`  |
|                   | `adminAccount.logout()` | ✅ `javaClass: Account`, `objectClass: AdminAccount` |

In a normal class, the last call would only be recorded with [`includeSubclasses`](#includesubclasses).

**An implementation that calls `super`** has [one event](./event-filters.md#overview), for the outer call. But if an object passes the call on to another one of the same type, each has an event. For example, `getSharedPreferences` of a `Context` has two: an activity passes it on to the `ContextImpl` that it holds. Their `objectId` differs.

Examples: [Java](./examples/android/java/01_basic_hooking/09_interfaces_and_abstract_classes.yaml), [Objective-C](./examples/ios/objc/01_basic_hooking/07_protocols.yaml), [Swift](./examples/ios/swift/01_basic_hooking/09_protocols.yaml)

### `includeSubclasses`

Apps override many methods of Android and iOS, e.g. `onReceivedSslError` of `WebViewClient`, to decide what happens if a certificate is wrong. The call then runs the code of the app, and a hook on `WebViewClient` doesn't record it. In an obfuscated app, you often don't know the name of the app's class, e.g. `a.b.c`.

With `includeSubclasses: true`, frooky also hooks the implementations of all subclasses, also of those that load later. The event has the class of the app as `objectClass`:

```yaml
javaClass: android.webkit.WebViewClient
includeSubclasses: true
hooks:
  - onReceivedSslError
```

With the classes from [above](#general-rules), a hook on `Cache` then gives these events:

| Call                 | Event                                             | Without the option |
| -------------------- | ------------------------------------------------- | :----------------: |
| `cache.save()`       | ✅ `javaClass: Cache`                             |         ✅         |
| `tokenCache.save()`  | ✅ `javaClass: Cache`, `objectClass: TokenCache`  |         ✅         |
| `secureCache.save()` | ✅ `javaClass: Cache`, `objectClass: SecureCache` |         ❌         |

- **It changes nothing for an interface, a protocol or an abstract class,** as these always stand for all classes below them. On `java.lang.Object` and `NSObject`, frooky rejects this option, as nearly every class extends them.
- **If you know the class or the package of the app,** name it instead, e.g. `javaClass: com.example.**`. This leaves out the classes of Android and of other libraries.

Examples: [Java](./examples/android/java/01_basic_hooking/10_include_subclasses.yaml), [Objective-C](./examples/ios/objc/01_basic_hooking/06_include_subclasses.yaml), [Swift](./examples/ios/swift/01_basic_hooking/10_include_subclasses.yaml)

## Wildcards

A name with a `*` is a pattern. The `*` matches any characters, also none, in the name of a method, a function, a class, a type or a module:

```yaml
hookCollections:
  - javaClass: javax.crypto.Cipher
    hooks:
      - get*      # getInstance, getIV, getParameters, ...
      - "*Final"  # doFinal. In YAML, a value that starts with a * needs quotes

  - module: libssl*.so  # libssl.so, libssl3.so, libssl_static.so, ...
    hooks:
      - SSL_read*
```

- **Methods:** a pattern also matches the [inherited](#inherited-methods) ones, so `"*"` is what an IDE lists after `this.` or `self.` in the class. Only the methods of `java.lang.Object` and `NSObject`, e.g. `hashCode`, and the constructors of Java need their exact name.
- **Functions:** a pattern only matches exported ones. A function with several names is hooked once, and so is one that another library re-exports.
- **Classes, types and modules:** a pattern also matches those that load later. Java classes have [rules of their own](#class-wildcards).
- **`params` and `returns`** apply to every match. In Java and Swift, frooky then only hooks the methods that have this overload. In native and Objective-C hooks, use them only for functions or methods with the same parameters.

Examples: Java [methods](./examples/android/java/01_basic_hooking/05_method_wildcards.yaml) and [classes](./examples/android/java/01_basic_hooking/06_class_wildcards.yaml), native [functions](./examples/android/native/01_basic_hooking/03_symbol_wildcards.yaml) and [modules](./examples/android/native/01_basic_hooking/04_module_wildcards.yaml), Objective-C [methods](./examples/ios/objc/01_basic_hooking/03_selector_wildcards.yaml) and [classes](./examples/ios/objc/01_basic_hooking/04_class_wildcards.yaml), Swift [methods](./examples/ios/swift/01_basic_hooking/05_method_wildcards.yaml) and [types](./examples/ios/swift/01_basic_hooking/06_type_wildcards.yaml)

## Java Hooks

What applies to all languages is in the [chapters above](#structure).

```yaml
javaClass: android.webkit.WebView
hooks:
  - $init     # every constructor
  - loadUrl   # loadUrl(String) and loadUrl(String, Map)
```

Write a class with its package, and a nested class as in the API reference: `android.content.ClipData.Item`. Only inside a class with a lowercase name, e.g. in an app minified with R8, a nested one needs the `$` of its name at runtime: `a.b$c`.

See the [examples](./examples/android/java/01_basic_hooking/), [Decoders for Java Hooks](./decoders/java.md) and [Under the Hood: Java Hooks](./under-the-hood/java.md).

### Java Types

Write the types in `params` as in Java, but without type arguments: `int`, `String...`, `ClipData.Item`, and `List` for a `List<String>`. In YAML, an array needs quotes: `"byte[]"`.

- **The package can be left out:** `String` is `java.lang.String`. If a type then fits several overloads, e.g. `Date` for `java.util.Date` and `java.sql.Date`, frooky skips the hook with a warning that lists them. `javaClass`, `classLoader`, and the `class` of `constant` and `bitmask` always need it.
- **An [inherited](#inherited-methods) overload** has the types of the class that declares it, e.g. `java.lang.Object` twice for the `put` of a class that extends `java.util.HashMap`.
- **Types from a Frida script work too:** `"[B"` is `byte[]`, and `ClipData$Item` is `ClipData.Item`. The [events](./output.md#java-types-in-events) show all of them as in Java, unless you use `--frida-types`.

Examples: [overloads](./examples/android/java/01_basic_hooking/02_select_overloads.yaml), [types of Frida](./examples/android/java/01_basic_hooking/08_frida_syntax.yaml)

### Kotlin Functions

Kotlin code is hooked as the Java code that its compiler makes of it, with the names and types that it has there:

| In Kotlin                              | In the hook file                                                            |
| -------------------------------------- | --------------------------------------------------------------------------- |
| A function outside a class, `Utils.kt` | `javaClass: com.example.UtilsKt`                                            |
| A function of a `companion object`     | `javaClass: com.example.Api.Companion`                                      |
| A property `token`                     | `getToken`, and for a `var` also `setToken`                                 |
| `Int`, `ByteArray`                     | `int`, `"byte[]"`                                                           |
| `fun login(id: UserId)`, a value class | `login`, and in `params` the type that the value class holds, e.g. `String` |
| `internal fun sign(data: String)`      | `sign`                                                                      |
| `suspend fun loadToken(user: String)`  | `loadToken`, and in `params` `[String, user]`, as in Kotlin                 |

- **The compiler adds something to some names:** a hash for a function with a value class, e.g. `login-a1B2c3D`, and the name of the module for an `internal` one, e.g. `sign$app`. The name without it stands for all of them. To hook a single one, write its full name, which the event shows.
- **A value class** is shown by the value that it holds. Unsigned numbers are value classes too, so a `UInt` above 2,147,483,647 is a negative `int`, e.g. `-294967296` for `4000000000`.
- **A `suspend` function that has to wait** is recorded when its result is there. `returnFilter`, `set` and `out` parameters work on this result, and a failure is an [`exception`](./output.md#exceptions). `COROUTINE_SUSPENDED` as the `returnValue` means that frooky didn't see the result, e.g. because it was stopped before. The additional last parameter, a `kotlin.coroutines.Continuation`, is only in the event if you leave out `params`.
- **In an app minified with R8,** frooky doesn't recognize a `suspend` function. Leave out `params`, or also write the last parameter with its name in the app, e.g. `zn`. A result that comes later is then missing, or in a second event that has `null` or `0` for the arguments.
- **An `inline` function** isn't recorded, as the Kotlin code that calls it has a copy of it.

Example: [`11_kotlin_functions.yaml`](./examples/android/java/01_basic_hooking/11_kotlin_functions.yaml)

### Java Interfaces and Abstract Classes

The [general rules](#interfaces-and-abstract-classes) hold for both, and also for the private classes of Android that implement them. For example, an app gets its `HttpsURLConnection` as an object of the private class `HttpsURLConnectionImpl`, and a hook on `setHostnameVerifier` of the public class `javax.net.ssl.HttpsURLConnection` finds it there.

**An implementation that the app creates at runtime** with `java.lang.reflect.Proxy`, e.g. for an API interface of Retrofit, isn't found. Hook `invoke` of `java.lang.reflect.InvocationHandler` instead: its arguments are the called method and its arguments.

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
| `tokenFile.refresh()`             | ✅ `javaClass: TokenStore`, `objectClass: TokenFile`             |
| `tokenCache.refresh()`            | ❌ It runs the `default` implementation, which frooky can't hook |

frooky warns about it. To see the other calls, hook a method that the `default` one calls.

See [`09_interfaces_and_abstract_classes.yaml`](./examples/android/java/01_basic_hooking/09_interfaces_and_abstract_classes.yaml).

### Class Wildcards

| Wildcard | Matches                            | Example                                                                                                                              |
| -------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `*`      | At least one character, but no dot | `org.owasp.*.HttpClient`, `org.owasp.net.*Client`                                                                                    |
| `**`     | Any number of packages, also none  | `org.owasp.**.HttpClient` also matches `org.owasp.HttpClient`. `android.**` matches the loaded classes in `android` and its packages |

- **Classes of the app** match also if it hasn't used them yet. Classes of Android only match if they are loaded at [`targetReady`](./hook-installation-timing.md#targetready), or when frooky attaches: hook any other one by its exact name.
- **Nested classes** match too: `android.content.*` also hooks `android.content.ClipData.Item`, and `android.content.ClipData.*` only the classes in `ClipData`. For the anonymous classes of `MastgTest`, e.g. `MastgTest$1`, write `org.owasp.mastestapp.MastgTest$*`.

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

See [`04_custom_class_loaders.yaml`](./examples/android/java/01_basic_hooking/04_custom_class_loaders.yaml).

### Limits of Java Hooks

- **Calls of short methods can be missing:** when Android compiles a method, it copies short ones that it calls into it, and a hook doesn't see these calls. For example, `Intent.putExtra()` has a copy of `Bundle.putString()`. frooky can't notice it. Hook the longer method, e.g. `putExtra`, or run frooky with [`--deoptimize-java`](./cli.md#java-without-compiled-code), which makes the app slower.
- **Some hooked calls end the app:** those near the end of a thread's stack, so don't hook a method that the app calls recursively and very deeply, and those that pass an array of more than about 50,000 objects, e.g. an `Object[]`.
- **A hook runs the static initializer of its class** when it is installed, which can be earlier than the app would. A class wildcard runs those of all classes that it matches.

## Native Hooks

What applies to all languages is in the [chapters above](#structure).

```yaml
module: libssl.so
hooks:
  - SSL_new
  - SSL_free
```

- **`module` is the file name of a library,** without its path. On iOS, it is e.g. `libsystem_c.dylib`, a framework such as `Security`, or the main binary of the app. If several modules have this name, frooky hooks the function in each of them, e.g. in the `libcrypto.so` of the system, of Java's crypto (Conscrypt) and of the app.
- **A function that the module only links** belongs to another library, e.g. `malloc` to `libc.so`. Hook it there, with a [`callerFilter`](./event-filters.md#native-objective-c-and-swift-hooks) for the calls of your module.

See the examples for [Android](./examples/android/native/01_basic_hooking/) and [iOS](./examples/ios/native/01_basic_hooking/), [Decoders for Native Hooks](./decoders/native.md) and [Under the Hood: Native Hooks](./under-the-hood/native.md).

### Known Functions

frooky has a **frooky signature** for [common C functions](./known-functions.md), e.g. of the C library, OpenSSL and SQLite. It has the types of the parameters and the return value, and says what they mean. So the name of the function is enough, also if a [wildcard](#wildcards) matches it:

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

- **Your declaration wins over the frooky signature, which fills in the rest:** a hook with only `params` still has the return value and its [`errno`](./decoders/settings.md#errno-add-the-error-code-of-a-failed-call), and one with only `returns` still has all arguments. To record just the calls, write `params: []` and `returns: void`.
- **Settings apply to them too,** e.g. `[SSL_write, { byteFormat: hex }]`. For a setting of one argument, declare the `params` up to it, which are then the only ones in the event:

  ```yaml
  module: libc.so
  hooks:
    - symbol: unlink
      params:
        - [const char *, path, { argFilter: { startsWith: /data/ } }]
  ```

- **A call that never returns,** e.g. an `execve` that succeeds, is only recorded with `returns: void` and without `out` parameters, as frooky otherwise waits for its end. If the call ends or replaces the process, [the event can still be lost](./output.md#calls-without-an-event).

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

- **A type doesn't say how long a buffer is,** so it needs a [`slice`](./decoders/settings.md#slice-decode-only-the-part-with-the-data), nor that the function fills it: add [`direction: out`](./decoders/settings.md#direction-declare-the-time-of-decoding).
- **Names of types and structs** that only a library has go into [`types`](./decoders/README.md#types-decode-all-values-of-a-type). A type with a comma needs quotes, e.g. that of a callback: `["int (*)(int, X509_STORE_CTX *)", callback]`.
- **Optional arguments** (`...`), e.g. the `mode` of [`open`](https://www.man7.org/linux/man-pages/man2/open.2.html), can be declared like the others on Android. frooky can't know whether the caller passed them: `mode` only counts if `flags` has `O_CREAT` or `O_TMPFILE`. On iOS, leave them out, as frooky would show a wrong value.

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

- **Use the virtual address,** not the position in the file that a hex editor shows, and write it with `0x`: without it, the number is decimal.
- **An offset only fits one build and one ABI** of a library, so look it up again after an update of the app. It also needs the exact name of the module. If several modules have this name, frooky hooks only the first one that it finds.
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

- **Without `-` or `+`,** frooky hooks both methods if the class has both.
- **A block** is declared as `[block, reply]`, or as in the header and in quotes: `["void (^)(BOOL, NSError *)", reply]`.
- **A private method** is one whose name starts with `_`, by convention. A pattern leaves out those of a superclass, so name them exactly.
- **A class that the app registers itself,** e.g. with `objc_allocateClassPair`, is found if it exists when frooky loads the hook file. A later one is only found by its exact name, when the app next loads a module.

See the [examples](./examples/ios/objc/01_basic_hooking/), [Decoders for Objective-C Hooks](./decoders/objc.md) and [Under the Hood: Objective-C Hooks](./under-the-hood/objc.md).

### Objective-C Protocols

A protocol is the interface of Objective-C. A hook on it records the method in [each class that implements it](#interfaces-and-abstract-classes), also in a class of Swift. For example, iOS asks an object of the app whether it trusts a server. You only name the protocol, and not the class of the app:

```yaml
objcClass: NSURLSessionDelegate
hooks:
  - "-URLSession:didReceiveChallenge:completionHandler:"
```

- **Use the name of Objective-C,** also if the app is written in Swift, where this protocol is called `URLSessionDelegate`. This also works in a [stripped app](#stripped-apps), as iOS itself needs these names.
- **The class has to declare the protocol,** or extend one that does. To find a class that only has the method, name the classes of the app with a pattern, e.g. `objcClass: "*MyApp*"`. A pattern doesn't stand for a protocol.

If the class `MyDelegate` of the app implements it, the event has `objcClass: NSURLSessionDelegate` and `objectClass: MyDelegate`.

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
| `-length`                  | `[data length]`                          | ✅ `objcClass: NSData`, `objectClass: _NSInlineData` |
| `-writeToFile:atomically:` | `[data writeToFile:path atomically:YES]` | ✅ `objcClass: NSData`, `objectClass: _NSInlineData` |

frooky recognizes these classes by itself, e.g. `NSString`, `NSArray`, `NSDictionary`, `NSNumber`, `NSDate`, `NSFileHandle`, `NSInputStream` and `UIColor`. **If a hook on any other class of iOS records nothing, add [`includeSubclasses: true`](#includesubclasses),** e.g. for `UIPasteboard`, whose objects are of the private class `_UIConcretePasteboard`, or for `NSCoder`, `NSOperation` and `NSURLProtocol`, which only Apple's documentation calls abstract:

```yaml
objcClass: UIPasteboard
includeSubclasses: true
hooks:
  - "-setString:"
```

**The tasks of an `NSURLSession`** are objects of `NSURLSessionTask`, and not of `NSURLSessionDataTask` as Apple's documentation says. So hook `-resume` on `NSURLSessionTask`.

See [`05_abstract_classes.yaml`](./examples/ios/objc/01_basic_hooking/05_abstract_classes.yaml).

### Swift Classes

A Swift class that extends `NSObject` is an Objective-C class too, with its `@objc` methods, also in a [stripped app](#stripped-apps):

- **Name:** `<Module>.<Class>`, e.g. `MASTestApp.MastgSession`, or the name in `@objc(Name)`. A nested, private or generic class only has the mangled name from the binary, e.g. `_TtC10MASTestApp12MastgSession`.
- **Method:** its selector, e.g. `-loginWithUser:password:` for `login(user:password:)`. A pattern such as `"-login*"` finds it too.
- **Recorded calls:** only those through the Objective-C runtime, e.g. from `NotificationCenter`, a selector or Objective-C code. Swift code calls the method directly, unless it is `@objc dynamic`.

See [`03_objc_methods.yaml`](./examples/ios/swift/08_stripped_apps/03_objc_methods.yaml).

### Limits of Objective-C Hooks

- **Methods with the same code:** the linker of a release build can fold them into one. The hook then records the calls of all of them as calls of the hooked method, except on an iPhone without a jailbreak.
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

| `swiftType`               | Hooks                                                                      |
| ------------------------- | -------------------------------------------------------------------------- |
| `MyApp.LoginViewModel`    | The type `LoginViewModel` of the module `MyApp`                            |
| `LoginViewModel`          | All types of this name, in every module that is loaded                     |
| `CryptoKit.Insecure.MD5`  | The type `MD5` nested in `Insecure`. `Insecure.MD5` and `MD5` match it too |
| `Foundation.URL.DeepLink` | The type `DeepLink` that your app adds to `URL` in an extension            |

The hooks are methods and initializers. A property, e.g. `httpBody`, can't be hooked in Swift. One of an Objective-C class can, with an [Objective-C hook](#objective-c-hooks) on its getter or setter, e.g. `-biometryType` of `LAContext`.

| Method                                   | Hooks                                                       |
| ---------------------------------------- | ----------------------------------------------------------- |
| `authenticate`                           | Every overload of `authenticate`                            |
| `authenticate(user:password:)`           | The overload with the argument labels `user` and `password` |
| `passString(_:)`                         | The overload with one argument without a label              |
| `logout()`                               | The overload without arguments                              |
| `$s10Foundation3URLV6stringACSgSSh_tcfC` | The method of this mangled symbol, here `URL.init(string:)` |

- **A mangled symbol** comes from a disassembler, or from the `symbol` of an event. It starts with `$s` (Swift 5), `$S` (4.2) or `_T0` (4), and you can leave out the additional `_` that symbol tables put in front of it. `swift demangle '<symbol>'` on a Mac shows its method, which has to be one of the `swiftType`. It is the only way to hook a method that another module adds in an extension, e.g. your app to `URL`. If the extension has a `where` clause, the method can't be hooked.
- **A class [inherits](#inherited-methods) methods** from other Swift classes, but no initializers. For a method that it inherits from Objective-C, e.g. from `UIViewController`, declare an [Objective-C hook](#swift-classes).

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

- **Write a type as in Swift's documentation,** with or without its module, and in quotes if it has `[` or `?`: `String`, `"[Int]"`, `"Int?"`, `Data.WritingOptions`. A class that Swift names without `NS` needs it: `NSURLSession`, not `URLSession`.
- **A type alias** isn't resolved, e.g. `NSErrorPointer`, except for `TimeInterval`. A generic parameter of the method fits every type.

If no overload fits, the warning lists the types that the methods take. An `async` method is recorded when it completes.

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

| Hook                        | Call                   | Event                                                        |
| --------------------------- | ---------------------- | ------------------------------------------------------------ |
| `save()` of `TokenStore`    | `tokenFile.save()`     | ✅ `swiftType: TokenStore`, `objectClass: TokenFile`         |
|                             | `tokenCache.save()`    | ✅ `swiftType: TokenStore`, `objectClass: TokenCache`        |
|                             | `cache.save()`         | ❌ It runs the same code, but a `Cache` isn't a `TokenStore` |
| `refresh()` of `TokenStore` | `tokenFile.refresh()`  | ✅ `swiftType: TokenStore`, `objectClass: TokenFile`         |
|                             | `tokenCache.refresh()` | ✅ `swiftType: TokenStore`, `objectClass: TokenCache`        |
| `refresh()` of `TokenCache` | `tokenCache.refresh()` | ✅ `swiftType: TokenCache`                                   |

So a hook on `finalize()` of the protocol `CryptoKit.HashFunction` records every hash function of CryptoKit, and one on `hash(data:)` of `CryptoKit.SHA256` works although the code is in this protocol.

- **In a release build,** the compiler can copy the code of a protocol into the app. Then hook the functions that it calls, e.g. `update(bufferPointer:)` and `finalize()` instead of `hash(data:)`. If the app is [stripped](#stripped-apps), frooky doesn't find the methods of a protocol that the app declares itself, and warns.
- **Thousands of types implement a protocol such as `Swift.Encodable`.** A hook on its `encode(to:)` becomes about 8,300, and the app waits more than a minute for them. Name the types of the app instead, e.g. `swiftType: "MyApp.*"`.
- **Not found** are an initializer in an extension of a protocol, and the code of a protocol if `swiftType` is a pattern.

See [`09_protocols.yaml`](./examples/ios/swift/01_basic_hooking/09_protocols.yaml).

### Stripped Apps

In a stripped app, e.g. a release build, the app's own Swift methods have no symbols. frooky then finds them neither by name nor by symbol, and warns. [Release Builds](./ios.md#release-builds) lists the hooks that still work.

One kind of the app's own methods is still found by name: those that a Swift protocol of Apple's declares, e.g. `encode(to:)` of `Encodable`. This hook records which types of the app are encoded, e.g. to send them as JSON:

```yaml
swiftType: MyApp.*
hooks:
  - encode(to:)
```

Only calls through the protocol are recorded, e.g. those of `JSONEncoder`, and not all that the app makes directly on the type. Generic methods, properties and the initializers of classes, e.g. `init(from:)`, aren't found. Those of structs and enums are.

See [`06_protocol_methods.yaml`](./examples/ios/swift/08_stripped_apps/06_protocol_methods.yaml).

### Limits of Swift Hooks

- **`frida-swift-bridge` doesn't support every method.** frooky skips one with a warning if it has a same-type `where` clause, e.g. `where A.ParseOutput == Foundation.URL`, a parameter pack (`repeat each T`) or a noncopyable type (`~Copyable`). The same holds for a method that is `async` or has generic values, if it also has an enum or option set of C, e.g. `Data.WritingOptions`.
- **A text with a NUL character** can't be read if the method is `async` or generic, throws a typed error, or has a closure or an `inout` parameter. Such a call has no event.
- **In a release build,** methods with the same code can be one function, as in [Objective-C](#limits-of-objective-c-hooks), and the compiler can change the parameters of the app's own functions. How frooky decodes such a call isn't tested.
