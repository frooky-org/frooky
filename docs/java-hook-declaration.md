# Java Hook Declaration

A Java hook collection hooks methods of one Java class.

> [!TIP]
> [Best Practices](./best-practices.md#copy-the-official-declaration) says how to declare a Java hook well.

<!-- TOC -->

- [Structure](#structure)
- [Basic Usage](#basic-usage)
- [Class Wildcards](#class-wildcards)
- [Method Wildcards](#method-wildcards)
- [Parameters and Return Values](#parameters-and-return-values)
  - [Method Overloads](#method-overloads)
- [Inherited Methods](#inherited-methods)
- [Subclasses, Abstract Classes and Interfaces](#subclasses-abstract-classes-and-interfaces)
- [Class Loaders](#class-loaders)
  - [Classes of Custom Class Loaders](#classes-of-custom-class-loaders)
- [Settings](#settings)
- [Java Types](#java-types)
  - [Nested Classes](#nested-classes)
  - [Frida Syntax](#frida-syntax)
- [Limitations](#limitations)

<!-- /TOC -->

## Structure

```yaml
javaClass: <fully qualified class name>
includeSubclasses: true                                 # Optional. Also hook concrete subclasses and implementations
classLoader: <fully qualified ClassLoader class name>   # Optional, see Classes of Custom Class Loaders
settings:                             # Optional. Override the file's settings for this collection
  <settings>
hooks:
  - <method name>                     # short form
  - [<method name>, { <settings> }]   # short form with settings
  - method: <method name>             # long form
    params:                           # Optional. Selects an overload. Default: all overloads
      - <type>
      - [<type>, <name>]                                          # The events show the name next to the value
      - [<type>, { <settings> }]
      - [<type>, <name>, { <settings> }]
      - { type: <type>, name: <name>, settings: { <settings> } }  # The same in the long form
    returns: { <settings> }           # Optional. Long form: { settings: { <settings> } }
    settings:                         # Optional. Override the collection's settings for this hook
      <settings>
```

| Form                | Hooks                                                                                                       |
| ------------------- | ----------------------------------------------------------------------------------------------------------- |
| Short               | All overloads of the method                                                                                 |
| Short with settings | All overloads of the method, with its own `settings`                                                        |
| Long                | The overload with the types of `params`, or all overloads without it, with its own `returns` and `settings` |

`params` and `returns` are described in [Parameters and Return Values](#parameters-and-return-values).

## Basic Usage

```yaml
javaClass: android.webkit.WebView
hooks:
  - $init
  - loadUrl
```

This hooks every overload of the `WebView` constructor and of `loadUrl`:

```kotlin
WebView(context: Context)
WebView(context: Context, attrs: AttributeSet?)
WebView(context: Context, attrs: AttributeSet?, defStyleAttr: Int)
WebView(context: Context, attrs: AttributeSet?, defStyleAttr: Int, privateBrowsing: Boolean)
WebView(context: Context, attrs: AttributeSet?, defStyleAttr: Int, defStyleRes: Int)
WebView.loadUrl(url: String)
WebView.loadUrl(url: String, additionalHttpHeaders: MutableMap<String!, String!>)
```

- `$init` is the constructor. Events and hook statistics name constructors `$init` too.
- A nested class is written with `.`, e.g. `android.security.keystore.KeyGenParameterSpec.Builder`, see [Nested Classes](#nested-classes).
- A class is written by its fully qualified name with dots. frooky rejects a hook file whose `javaClass` or `classLoader` is no such name, e.g. an empty one, `com/example/Foo` or the JVM descriptor `Lcom/example/Foo;`.

## Class Wildcards

| Pattern | Matches                                                               | Example                                                                                                                               |
| ------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `*`     | One package segment or part of one, never across the `.` of a package | `org.owasp.*.HttpClient`, `org.owasp.net.*Client`                                                                                     |
| `**`    | Any number of package segments, also none                             | `android.**` hooks the loaded classes in `android` and its subpackages. `org.owasp.**.HttpClient` also matches `org.owasp.HttpClient` |

- **Classes the app hasn't used yet** are hooked too: frooky hooks every matching class of the app and of its class loaders.
- **Classes of Android itself** are only hooked if they are loaded at [`targetReady`](./hook-installation-timing.md#targetready), or when frooky attaches. To hook another one, write its name without a wildcard.
- **Class loaders the app creates later:** frooky hooks their matching classes while the class loader is created. If no class matched before, the declaration waits until one does.
- **Nested classes** match too, as their name at runtime has a `$`: `android.content.*` also hooks `android.content.ClipData.Item`. For the [nested classes](#nested-classes) of one class, write a `.`: `android.content.ClipData.*`.
- **Classes without a name in Java,** e.g. the anonymous class `MastgTest$1`, match `org.owasp.mastestapp.*`, but not `org.owasp.mastestapp.MastgTest.*`. To select them, write the `$`: `org.owasp.mastestapp.MastgTest$*`.
- **Time:** reading the class names of a large app takes up to about a second. For a class loader created later, frooky reads them while it is created, which delays it by up to about 0.1 seconds.

See [`06_class_wildcards.yaml`](./examples/android/java/01_basic_hooking/06_class_wildcards.yaml).

## Method Wildcards

A `*` or `**` in a method name matches any characters, also none. frooky hooks every overload of each matching method.

```yaml
javaClass: javax.crypto.Cipher
hooks:
  - get*          # getInstance, getIV, getParameters, ...
  - "*Final"      # doFinal
```

- A pattern only matches the methods the class declares itself, not inherited ones (e.g. `hashCode` of `java.lang.Object`) and not constructors. Hook those by name, see [Inherited Methods](#inherited-methods).
- With `params`, frooky hooks the overload with these types of each matching method that has it.
- Methods that frooky never hooks (e.g. `System.loadLibrary`, see [Blocked Functions](./app-stability.md#blocked-functions)) are skipped with a warning, also when a pattern matches them.
- Method and class wildcards can be combined, e.g. `javaClass: org.owasp.*.HttpClient` with `send*`.

See [`05_method_wildcards.yaml`](./examples/android/java/01_basic_hooking/05_method_wildcards.yaml).

## Parameters and Return Values

frooky gets all types by reflection, so a hook works without `params` and `returns`. `params` selects one overload and gives its parameters names and settings, `returns` sets how the return value is decoded:

```yaml
javaClass: android.util.Base64
hooks:
  # encodeToString(input: ByteArray!, flags: Int): String!
  - method: encodeToString
    params:
      - ["byte[]", input, { maxLength: 64 }]
      - [int, flags]
    returns: { decoder: base64 }
```

- **`params`** has every parameter of the overload, with its [Java type](#java-types).
- **`returns`** only has settings, as the return type is known. Without `params`, it applies to every overload.

[All Settings](./hook-files.md#all-settings) says which settings a parameter and a return value can have.

Examples: [`01_named_parameters.yaml`](./examples/android/java/02_parameters_and_return_values/01_named_parameters.yaml), [`03_return_values.yaml`](./examples/android/java/02_parameters_and_return_values/03_return_values.yaml)

### Method Overloads

Without `params`, frooky hooks every overload of a method. With `params`, it hooks only the overload that takes these types. For two overloads, declare two hooks:

```yaml
javaClass: android.content.Intent
hooks:
  - method: putExtra
    params:
      - [java.lang.String, name]
      - [java.lang.String, value]
  - method: putExtra
    params:
      - [java.lang.String, name]
      - ["boolean[]", value]
```

This hooks these two overloads:

```kotlin
Intent.putExtra(name: String!, value: String?): Intent
Intent.putExtra(name: String!, value: BooleanArray?): Intent
```

The parameter types must match the method's exactly, written as [Java types](#java-types) (`String` is enough for `java.lang.String`). An overload that doesn't exist is skipped with a warning.

## Inherited Methods

A method name also finds a method the class doesn't declare itself but inherits from a superclass:

```yaml
javaClass: android.app.Activity
hooks:
  - getSharedPreferences   # declared by android.content.ContextWrapper
```

An inherited method exists once, in the class that declares it, so frooky hooks it there and records only the calls on instances of the hooked class and its subclasses. A `getSharedPreferences` of a `Service`, which inherits the same method, isn't recorded.

**In the event and the logs:**

- The event names the hooked class as `javaClass` and the class that declares the method as `declaringClass`, see [Output](./output.md#java-events).
- frooky logs which class the method is inherited from. The [hook statistics](./cli.md#hook-statistics) list the hook under the hooked class, e.g. `android.app.Activity.getSharedPreferences`, and count the calls on other objects as filtered.

**What is hooked:**

- **A method the class overrides is its own:** it is hooked in the class, and calls of the superclass's method on other objects never reach the hook.
- **Without `params`,** frooky hooks the overloads of the nearest class that declares the method name, not the ones only a class further up has.
- **With `params`,** write the types as the declaring class declares them, e.g. `put(java.lang.Object, java.lang.Object)` for a map of the app that extends `java.util.HashMap`. The overload can come from another superclass than the method's other overloads, e.g. `read(byte[])` of `java.io.BufferedInputStream`, which `java.io.FilterInputStream` declares.
- **To record the calls on every object,** hook the declaring class itself, e.g. `javaClass: android.content.ContextWrapper`.

**Limits:**

- **The hook runs for every call of the method in the process.** A hook on a method of a widely used class, e.g. `hashCode` or `toString` of `java.lang.Object`, slows the app down even if few calls are recorded. `getClass` of `java.lang.Object` is [blocked](./app-stability.md#blocked-functions).
- **An inherited static method** has no instance to tell its calls apart by, so frooky skips the hook with a warning that names the declaring class. Hook the method there.

See [`07_inherited_methods.yaml`](./examples/android/java/01_basic_hooking/07_inherited_methods.yaml).

## Subclasses, Abstract Classes and Interfaces

By default, frooky hooks only the named class. That misses implementations of interfaces (such as `X509TrustManager`), implementations of `abstract` methods (such as `WebSettings.setJavaScriptEnabled`), and subclasses that override a base method (such as `WebViewClient`).

Set `includeSubclasses: true` on the collection to hook concrete implementations and overrides:

```yaml
javaClass: javax.net.ssl.X509TrustManager
includeSubclasses: true
hooks:
  - checkServerTrusted
```

```json
{
  "type": "call",
  "kind": "java",
  "javaClass": "org.owasp.mastestapp.AppTrustManager",
  "method": "checkServerTrusted",
  "argsIn": [
    { "type": "java.security.cert.X509Certificate[]", "value": [{ "type": "com.android.org.conscrypt.OpenSSLX509Certificate", "value": { "subject": "CN=...", "..." : "..." } }] },
    { "type": "java.lang.String", "value": "ECDHE_ECDSA" }
  ]
}
```

- **Interfaces and `abstract` methods:** hooked in every concrete class that implements them, and a `default` method of an interface only in the classes that override it. Without `includeSubclasses: true`, frooky skips them and logs a warning, as they have no implementation of their own.
- **Concrete base classes:** frooky hooks the base method (for subclasses that inherit it without overriding) and every concrete subclass that overrides it. If an override calls `super`, only the outer call is recorded, see [Event Filters](./event-filters.md#how-can-frooky-filter-events). Without `includeSubclasses: true`, frooky warns when loaded subclasses override the method.
- **In the event:** `javaClass` names the concrete class whose method ran, e.g. `org.owasp.mastestapp.AppTrustManager` or `org.owasp.mastestapp.AppWebViewClient`.
- **Classes that load later**, e.g. from `DexClassLoader`, `InMemoryDexClassLoader` or the WebView APK, are hooked when their class loader is created.
- **Limits:** `java.lang.Object` with `includeSubclasses: true` is skipped with a warning. frooky also warns when one hook matches more than 50 classes, e.g. `java.util.Iterator`, as hooking many implementations can slow the app down.

See [`09_subclasses.yaml`](./examples/android/java/01_basic_hooking/09_subclasses.yaml), and [Java Hooks: Resolve the Class](./under-the-hood/java.md#resolve-the-class) in Under the Hood.

## Class Loaders

frooky looks a class up in every class loader of the app, not only in the app's own:

- **Classes of the app and of Android** are found right away.
- **Classes in a class loader the app creates later**, such as a plugin, downloaded code loaded with `DexClassLoader`, or the WebView implementation, are hooked while that class loader is created, before any of its code runs.
- **A class that no class loader has yet** is reported as waiting once the app has started, and hooked as soon as a class loader has it. See [Java Hooks: Resolve the Class](./under-the-hood/java.md#resolve-the-class) in Under the Hood.

### Classes of Custom Class Loaders

frooky doesn't see the classes of a class loader that extends `ClassLoader` directly and defines classes itself, e.g. with `DexFile.loadClass()`. A class that exists in several class loaders is hooked in the first one frooky finds, usually the app's.

For both, name the class loader in `classLoader`. frooky then hooks the class only as instances of that class loader load it, before `loadClass()` returns it. With a [class wildcard](#class-wildcards), it hooks every matching class they load, each class once:

```yaml
javaClass: org.owasp.mastestapp.PluginGreeter
classLoader: org.owasp.mastestapp.PluginClassLoader
hooks:
  - greet
```

See [`04_custom_class_loaders.yaml`](./examples/android/java/01_basic_hooking/04_custom_class_loaders.yaml).

## Settings

`settings` can be set on the collection or on a hook, see [All Settings](./hook-files.md#all-settings):

```yaml
javaClass: android.database.sqlite.SQLiteDatabase
settings:
  javaStackTrace: true
  maxStackFrames: 5
  callerFilter: { startsWith: org.owasp.mastestapp. }
hooks:
  - method: delete
    params:
      - [java.lang.String, table]
      - [java.lang.String, whereClause]
      - ["java.lang.String[]", whereArgs]
```

## Java Types

Parameter types are written as in Java and the [Android API reference](https://developer.android.com/reference), with or without the package of a class:

| Java type                 | In the hook file                                   |
| ------------------------- | -------------------------------------------------- |
| `int`, `boolean`          | `int`, `boolean`                                   |
| `String`                  | `String` or `java.lang.String`                     |
| `byte[]`                  | `byte[]`                                           |
| `int[][]`                 | `int[][]`                                          |
| `String[]` or `String...` | `String[]` or `String...`                          |
| `ClipData.Item`           | `ClipData.Item` or `android.content.ClipData.Item` |
| `List<String>`            | `List` or `java.util.List`                         |

- Quote array types in YAML, e.g. `"byte[]"`.
- Leave out type arguments: `java.util.List<java.lang.String>` isn't supported.
- Without a package, a type fits any class of that name the method takes, also one of the app. If several overloads fit, e.g. `Date` for `java.util.Date` and `java.sql.Date`, frooky skips the hook with a warning that lists them. `javaClass`, `classLoader` and the `class` of `constant` and `bitmask` always need the package.
- Events show every type as in Java with its package, see [Java Types in Events](./output.md#java-types-in-events).

### Nested Classes

A nested class is written with `.` in `javaClass`, `classLoader`, the `class` of `constant` and `bitmask`, and parameter types. Its name at runtime has a `$`, so frooky tries the name as written first, and then with `$` for the dots after capitalized names, from right to left:

1. `com.example.Main.Outer.Inner`
2. `com.example.Main.Outer$Inner`
3. `com.example.Main$Outer$Inner`

Classes nested in one whose name starts with a lowercase letter (as in apps minified with R8, e.g. `a.b$c`) need the `$`.

### Frida Syntax

frooky also accepts types and classes as Frida writes them, e.g. copied from a Frida script or an event: arrays as [JVM descriptors](https://docs.oracle.com/javase/specs/jvms/se21/html/jvms-4.html#jvms-4.3.2) with dots in class names, and nested classes with `$`. Both styles select the same classes and methods, and can be mixed.

| Java style                                    | Frida syntax                       |
| --------------------------------------------- | ---------------------------------- |
| `boolean[]`                                   | `[Z`                               |
| `byte[]`                                      | `[B`                               |
| `char[]`                                      | `[C`                               |
| `short[]`                                     | `[S`                               |
| `int[]`                                       | `[I`                               |
| `long[]`                                      | `[J`                               |
| `float[]`                                     | `[F`                               |
| `double[]`                                    | `[D`                               |
| `int[][]`                                     | `[[I`                              |
| `java.lang.String[]` or `java.lang.String...` | `[Ljava.lang.String;`              |
| `android.content.ClipData.Item`               | `android.content.ClipData$Item`    |
| `android.content.ClipData.Item[]`             | `[Landroid.content.ClipData$Item;` |

Quote a type that starts with `[` in YAML, e.g. `"[B"`. See [`08_frida_syntax.yaml`](./examples/android/java/01_basic_hooking/08_frida_syntax.yaml).

## Limitations

- **Deep recursion:** a hooked method that is called near the end of a thread's stack can crash the app, where the call without a hook would still fit. frooky can't detect this. Don't hook a method that the app calls recursively and very deeply.
- **Very large arrays of objects:** a call that passes more than about 50,000 objects in an array, e.g. an `Object[]`, to a hooked method ends the app. Frida's Java bridge makes a reference to each of them, and Android allows 51,200.
- **Static initializers:** a hook runs the static initializer of its class when it is installed, which can be earlier than the app would. A class pattern runs those of all classes that it matches.
- **Some methods can't be hooked,** e.g. `System.loadLibrary`, see [Blocked Functions](./app-stability.md#blocked-functions).
- **`nativeStackTrace` isn't for Java hooks:** frooky rejects it in the `settings` of a Java hook collection or hook, and in those of the file it has no effect on them. See [Stack Traces](./stack-traces.md).
