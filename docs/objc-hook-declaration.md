# Objective-C Hook Declaration (iOS)

An Objective-C hook collection hooks methods of one Objective-C class, or of every class matching a pattern.

[frooky on iOS](./ios.md) describes how to reach an app, and [Under the Hood: Objective-C Hooks](./under-the-hood/objc.md) how these hooks work.

> [!TIP]
> [Best Practices](./best-practices.md#copy-the-official-declaration) says how to declare an Objective-C hook well.

<!-- TOC -->

- [Structure](#structure)
- [Basic Usage](#basic-usage)
- [Instance and Class Methods](#instance-and-class-methods)
- [Class and Selector Wildcards](#class-and-selector-wildcards)
- [Inherited Methods](#inherited-methods)
- [Subclasses and Class Clusters](#subclasses-and-class-clusters)
- [Parameters and Return Values](#parameters-and-return-values)
- [Swift Classes](#swift-classes)
- [Classes That Load Later](#classes-that-load-later)
- [Limitations](#limitations)

<!-- /TOC -->

## Structure

```yaml
objcClass: <class name or pattern>
includeSubclasses: true             # Optional. Also hook the subclasses that implement a method themselves
settings:                           # Optional. Override the file's settings for this collection
  <settings>
hooks:
  - <method>                        # short form
  - [<method>, { <settings> }]      # short form with settings
  - method: <method>                # long form
    params:                         # Optional. One per argument, without self and _cmd
      - <type>
      - [<type>, <name>]                                          # The events show the name next to the value
      - [<type>, { <settings> }]
      - [<type>, <name>, { <settings> }]
      - { type: <type>, name: <name>, settings: { <settings> } }  # The same in the long form
    returns: { <settings> }         # Optional. Long form: { settings: { <settings> } }
    settings:                       # Optional. Override the collection's settings for this hook
      <settings>
```

A `<method>` is a selector, optionally prefixed with `-` (instance method) or `+` (class method), as in Apple's documentation, e.g. `-setObject:forKey:` or `+URLWithString:`.

frooky reads the parameter and return types from the method's type encoding, so a hook needs no types. `params` names the arguments and sets their decoders, see [Parameters and Return Values](#parameters-and-return-values).

## Basic Usage

```yaml
objcClass: NSUserDefaults
hooks:
  - "-setObject:forKey:"
  - "-objectForKey:"
```

- Quote selectors, as YAML reads a `:` at the end as the key of a map.
- Whitespace in the method is ignored, so `- setObject:forKey:` is the same method.
- Log messages name a method as `-[NSUserDefaults setObject:forKey:]`. An event has the parts of this name, see [Objective-C Events](./output.md#objective-c-events-ios).

See the [examples](./examples/ios/objc/01_basic_hooking/).

## Instance and Class Methods

- `-sel` hooks the instance method `sel`, `+sel` the class method.
- Without `-` or `+`, frooky hooks both, if the class implements both.

The `method` of an event is written as in the hook file, e.g. `-setObject:forKey:`. Events of instance methods have the address of the receiver (`self`) as `objectId`, so events with the same `objectId` are about the same object.

## Class and Selector Wildcards

A `*` in `objcClass` or in the selector matches any characters, also none:

```yaml
objcClass: NSURLSession*
hooks:
  - "-dataTask*"
```

- A class pattern matches every loaded class whose name matches, and later also those that [load later](#classes-that-load-later). Enumerating all classes takes a moment in a large app.
- Classes registered at run time (`objc_allocateClassPair`) belong to no module: a pattern finds those that exist when frooky loads the hook file. To hook one that is registered later, write its exact name: frooky finds it [when the app next loads a module](#classes-that-load-later).
- A selector pattern only matches the methods each class implements itself, not [inherited ones](#inherited-methods).

## Inherited Methods

A selector also finds a method that the class doesn't implement itself but inherits from a superclass:

```yaml
objcClass: NSMutableURLRequest
hooks:
  - "-valueForHTTPHeaderField:" # implemented by NSURLRequest
```

frooky hooks the method of the superclass and records only the calls on the named class and its subclasses. The other calls count as filtered in the [hook statistics](./cli.md#hook-statistics).

- The event names the hooked class as `objcClass` and the superclass as `declaringClass`, see [Output](./output.md#objective-c-events-ios).
- The hook still runs for every call of the method, so a hook of a method of `NSObject`, e.g. `-init`, slows the app down even if few calls are recorded.
- Without `-` or `+`, frooky takes the instance method if the class inherits both.
- Class patterns and `includeSubclasses` only find methods that a class implements itself, besides those of the named class.

## Subclasses and Class Clusters

frooky hooks the method of the class itself, so a subclass that implements the method again, overriding it, isn't hooked. A subclass that only inherits the method runs the class's own implementation, so its calls are recorded.

That matters for class clusters such as `NSData`, `NSString`, `NSArray` or `NSURLSession`: the public class is only a facade, and the objects an app uses are private subclasses (e.g. `__NSCFData`) that implement most methods themselves. `includeSubclasses: true` hooks these subclasses too:

```yaml
objcClass: NSData
includeSubclasses: true
hooks:
  - "-writeToFile:atomically:"
```

- frooky hooks every loaded subclass that implements the method itself, also subclasses registered at run time, and keeps hooking subclasses that load later.
- An event names the class whose implementation ran, e.g. `__NSCFData`.
- Without `includeSubclasses`, frooky warns when loaded subclasses implement a hooked method themselves.
- A class with many subclasses gets as many hooks: use it for class clusters, not for e.g. `NSObject`.

## Parameters and Return Values

Without `params`, every argument is decoded by its type from the method's type encoding, e.g. `id`, `BOOL` or `id *`. Declare `params` to name the arguments, set their decoders or filter calls by their values. There must be one per argument of the method, without the implicit `self` and `_cmd`; otherwise frooky skips the method with a warning.

```yaml
objcClass: NSString
hooks:
  - method: "-writeToFile:atomically:encoding:error:"
    params:
      - [NSString *, path]
      - [BOOL, useAuxiliaryFile]
      - [NSStringEncoding, enc]
      - [NSError **, error, { direction: out }]
```

- A C value is decoded as its declared type, and an object by its class at runtime. Use the method's types.
- Which register an argument is in always comes from the method's type encoding, and so does how frooky calls a swizzled method. If you declare a type that belongs in the other kind of register, e.g. `int` for a `double`, frooky warns and decodes the bits of the real register as the declared type. The value is then wrong, but the app's call doesn't change.
- C types (`int`, `BOOL`, `NSInteger`, `CGFloat`, `char *`, ...) are decoded like native values, so `slice` and the native decoders work as in [native hooks](./decoders/native.md).
- Objects are decoded by their runtime class, see [Decoders for Objective-C Hooks](./decoders/objc.md).
- `returns` only takes how the return value is decoded, e.g. `{ decoder: string }`. A method returning `void` has no `returnValue`.

[All Settings](./hook-files.md#all-settings) says which settings a parameter and a return value can have.

## Swift Classes

A Swift class derived from `NSObject` is an Objective-C class too, with its `@objc` methods, also in a stripped app:

- **Name:** `<Module>.<Class>`, e.g. `MASTestApp.MastgSession`. The mangled name from the binary, e.g. `_TtC10MASTestApp12MastgSession`, works too. With `@objc(Name)`, the class has that name. A nested, private or generic class only has its mangled name.
- **Recorded calls:** only those through the Objective-C runtime, e.g. from `NotificationCenter`, a selector or Objective-C code. Swift code calls the Swift implementation directly, unless the method is `@objc dynamic`.

See [`03_objc_methods.yaml`](./examples/ios/swift/08_stripped_apps/03_objc_methods.yaml).

## Classes That Load Later

If a class isn't loaded when the hook file is loaded, its hooks are `waiting`. frooky looks the class up again whenever the app loads a module (a framework or dynamic library), and hooks it then. iOS has no point like [`targetReady`](./hook-installation-timing.md#targetready) on Android for this.

A class that is registered at run time, without a module load, is only found at the next module load. See [Timing](./under-the-hood/objc.md#timing) in Under the Hood.

## Limitations

- A hook doesn't cover the subclasses that implement the method again, e.g. those of class clusters, see [Subclasses and Class Clusters](#subclasses-and-class-clusters).
- frooky hooks the code of a method, its implementation (IMP). The linker of a release build can fold methods with the same machine code into one. The hook then records the calls of all of them, as calls of the hooked method. frooky warns about the methods of the same class that share a hooked implementation.
- A union, a bit field, a vector or a C++ class passed or returned by value isn't decoded, nor are the arguments after it, e.g. `[id not decoded]`. Structs such as `CGRect` are, see [Structs](./decoders/objc.md#structs).
- Variadic methods (e.g. `+stringWithFormat:`) only have their fixed arguments decoded. On an iPhone without a jailbreak, a hooked one gets at most 64 variable arguments, so don't hook a method that the app calls with more.
- `javaStackTrace` and `installEarly` are only for Android; `nativeStackTrace` names Objective-C frames by their symbols, e.g. `-[NSURLSession dataTaskWithRequest:]`.
- `callerFilter` matches the direct caller's module.
- **On an iPhone without a jailbreak,** `callerFilter` is slower, and some of Apple's methods can't be hooked: those that take or return a union, a bit field, a vector or a C++ class by value, or get a small struct on the stack. See [Limits Without a Jailbreak](./ios.md#limits-without-a-jailbreak).
