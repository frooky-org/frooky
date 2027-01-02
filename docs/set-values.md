# Set Values

`set` replaces an argument or a return value by a fixed one, e.g. to see how an app reacts to it. You are responsible for what this does to the app, see [Danger Zone](#danger-zone).

> [!TIP]
> [Best Practices](./best-practices.md#change-values-only-on-purpose) says what to do before you change a value.

<!-- TOC -->

- [`set`: Change a Value](#set-change-a-value)
- [What `set` Writes](#what-set-writes)
- [Pointers](#pointers)
- [Swift](#swift)
- [Where `set` Applies](#where-set-applies)
- [When frooky Stops](#when-frooky-stops)
- [Danger Zone](#danger-zone)

<!-- /TOC -->

## `set`: Change a Value

`set` in the settings of a parameter or of `returns` replaces that value. The call still runs, and the event keeps both values:

```yaml
javaClass: java.util.Random
hooks:
  - method: nextInt
    params:
      - [int, bound, { set: 7 }]
    returns: { set: 0 }
```

```json
{ "type": "int", "name": "bound", "originalValue": 100, "value": 7 }
```

[`value`](./output.md#common-event-fields) is what the app got, as in every event, and `originalValue` what the caller passed or the method returned. Only a value that frooky changed has an `originalValue`.

[Java](./hook-declaration.md#java-hooks), [native](./hook-declaration.md#native-hooks) and [Objective-C](./hook-declaration.md#objective-c-hooks) hooks can set the values in the next table. A [Swift hook (preview)](./hook-declaration.md#swift-hooks-preview) only sets numbers, `Bool` and `String`, see [Swift](#swift).

## What `set` Writes

The type of the YAML value decides what frooky builds, and the declared type of the parameter or return value decides whether it fits:

| Type                   | In YAML                         | Java                                                                                                                 | Native (C)                                                            | Objective-C                                                               |
| ---------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Whole number           | `7`, `-1`, `0xff`, `0o600`      | `int`, `long`, `short`, `byte`, and the boxed classes                                                                | Every integer type, e.g. `int`, `size_t`                              | `NSInteger`, `int`, `long`, and the other C integers, `NSNumber`          |
| Decimal number         | `0.5`, `-1.5`, `1e-3`           | `double`, `float`, and the boxed classes                                                                             | `double`, `float`                                                     | `double`, `float`, `CGFloat`, `NSNumber`                                  |
| Boolean                | `true`, `false`                 | `boolean`, `java.lang.Boolean`                                                                                       | `bool`                                                                | `BOOL`, `NSNumber`                                                        |
| Text                   | `text`, `"7"`                   | `java.lang.String`, `java.lang.CharSequence`, `java.lang.StringBuilder`, `char` (one character)                      | A pointer to characters or bytes, as a C string, or a `jstring`       | `NSString`, `NSMutableString`, or a `char *` as a C string                |
| Bytes as hex           | `{ hex: "0f23" }`               | `byte[]`, `java.nio.ByteBuffer`                                                                                      | The bytes behind a pointer, or a `jbyteArray`                         | `NSData`, `NSMutableData`, or the bytes behind a `char *`                 |
| Bytes as Base64        | `{ base64: "AAEC" }`            | The same as for hex                                                                                                  | The same as for hex                                                   | The same as for hex                                                       |
| List                   | `[1, 2, 3]`, `[this, is, text]` | An array of primitives or of texts, e.g. `int[]` or `String[]`, also nested, e.g. `int[][]`, but no `java.util.List` | Only whole numbers, behind a pointer to an integer type, e.g. `int *` | `NSArray`, its elements of any type in this table except null, also mixed |
| Map, its keys are text | `{ Host: example.org }`         | `java.util.Map` with texts as values, `android.os.Bundle` with texts, numbers and booleans                           | -                                                                     | `NSDictionary`, its values like the elements of a list                    |
| Null                   | `~`, `null`                     | `null`, for every object type                                                                                        | `NULL`, for every pointer                                             | `nil`, for every object and pointer                                       |

- **Numbers:** whole ones are exact up to the full 64 bits, e.g. `0xffffffffffffffff` for a `uint64_t`, and an unsigned 64-bit type also takes `-1` for all bits. A type for decimal numbers takes whole ones too.
- **Text needs quotes** if YAML would read it as another type, e.g. `"7"`, `"true"` or `"null"`.
- **Bytes need quotes** too, as `{ hex: 0023 }` would be the number 23. Hex accepts `0f23`, `0x0f23` and `x0f23`, and Base64 the standard and the URL-safe alphabet.
- **An object type** takes the value that fits it: a `java.lang.Object` takes a string, a number or a boolean. A whole number becomes an `Integer` or a `Long` in it and in a `Bundle`, also `1.0`, which the app can't read as a `double`. An `id` takes these values as an `NSString` or `NSNumber`, and also bytes, a list or a map as in the table. frooky always passes a new object, so what the method changes in it, e.g. in a `StringBuilder`, doesn't reach the caller.
- **frooky can't build an object of another class,** e.g. a `java.security.Key`, an `NSURL`, a block, or a struct passed by value. A URL can often be set as the text that the app creates it from, e.g. on `Uri.parse` or `+[NSURL URLWithString:]`.
- **In Objective-C hooks,** a parameter has to fit the class that the hook declares, so a number on an `NSString *` logs a warning. A returned object is usually only known as an `id`, so frooky can't check it: an app that gets an object of another class than it expects can crash.

## Pointers

Text, bytes or numbers set on a pointer become memory. For a return value, this is always memory of frooky's own. For a parameter, its [`direction`](./decoders/settings.md#direction-declare-the-time-of-decoding) says where frooky puts it:

| `direction`    | frooky writes                                                                                       | When                                                     | The caller's own buffer                         |
| -------------- | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | ----------------------------------------------- |
| `in` (default) | Into memory of its own, with a NUL byte at its end, and passes this pointer instead of the caller's | Before the call                                          | Stays as it is                                  |
| `inout`        | Into the memory that the caller passed                                                              | Before the call                                          | Changes, and the caller reads it after the call |
| `out`          | Into the memory that the caller passed                                                              | After the call. The event has the new value in `argsOut` | Changes, and the caller reads it after the call |

With `in`, the value can have any length. With `inout` and `out`, frooky writes as many bytes as the value has, also past the end of a smaller buffer, see [Danger Zone](#danger-zone). A write into read-only memory, e.g. a string literal, fails with a warning.

A list of whole numbers becomes an array of the type that the pointer points to, e.g. with 4 bytes for each `int`, and each number has to fit this type. Text gets a NUL byte at its end, as a C string.

In Objective-C hooks, a `char *` or another pointer that isn't an object only takes text, bytes or `~`, always as memory of frooky's own.

## Swift

A [Swift hook (preview)](./hook-declaration.md#swift-hooks-preview) takes these values, for parameters and for `returns`:

| Type           | In YAML         | Swift                                                                                         |
| -------------- | --------------- | --------------------------------------------------------------------------------------------- |
| Whole number   | `7`, `-1`       | `Int`, `UInt` and those of 8 to 64 bits, and the enums and option sets that Swift gets from C |
| Decimal number | `0.5`           | `Double`, `Float`, `CGFloat`                                                                  |
| Boolean        | `true`, `false` | `Bool`                                                                                        |
| Text           | `text`          | `String`                                                                                      |
| Null           | `~`             | `nil`, for an Optional of these types                                                         |

- **An `inout` parameter** changes before the call, and with `direction: out` after it. In an `async` method, `set` only works on the arguments, and not with `direction: out`.
- **Any other type,** e.g. `Data`, an array, a struct or a class, logs a warning, and so does an argument that Swift passes on the stack: usually the ninth number or later.

## Where `set` Applies

- **Only to the calls the hook records.** An [`argFilter`](./event-filters.md#argument-filters) or [`callerFilter`](./event-filters.md#filter-by-caller) also decides which calls are changed. A [`returnFilter`](./event-filters.md#return-filters) only does this for values that are set after the call, e.g. `returns: { returnFilter: { equals: false }, set: true }`: an argument is also changed in the calls that it drops. Every filter compares the original value.
- **With `direction: out`, `set` only works on a native pointer and on an `inout` parameter of Swift.** Anywhere else, frooky rejects the hook file or logs a warning: use the default `direction: in` there. So what a Java method writes into an array can't be set.
- **If several hooks on the same method set a value,** the app gets the one of the last hook, in the order of the hook files and of the hooks in them. Each event shows the original value and the one that its own hook sets.

If the declared type can't take the value, e.g. a text for an `int` in a Java hook, frooky [rejects the hook file](./hook-files.md#validation-and-autocompletion). Where only the running app shows it, e.g. for an object of another class, it logs a warning once, and records the call without changing it.

Anything beyond a fixed value is a [non-goal](./design-goals.md#non-goals) and belongs in [your own script](./cli.md#custom-scripts).

Examples: [Java](./examples/android/java/10_set_values/), [native](./examples/android/native/10_set_values/), [Objective-C](./examples/ios/objc/10_set_values/), [Swift](./examples/ios/swift/10_set_values/)

## When frooky Stops

When frooky stops, or [watch mode](./cli.md#watch-mode) removes the hook, new calls get their original values again. What `set` changed before that stays: values that the app has kept or saved, and buffers of the app that frooky wrote into with `direction: inout` or `out`. A pointer that was set stays valid, as frooky never frees its memory.

Restart the app to clear what it keeps in memory. What it saved, e.g. in a file or in its preferences, is still there after that.

## Danger Zone

frooky writes the value that the hook file asks for. It checks whether the value fits the declared type, but not whether the app can handle it, so a `set` can crash the app, corrupt its memory or change its data. Take special care with:

- **Length:** if another parameter has the length of the value, set it too, as the function reads as much as this parameter says. For a text, it usually counts bytes and not characters: `ü` has two in UTF-8. With `direction: inout` or `out`, a value longer than the caller's buffer overwrites what follows it.
- **Freed pointers:** don't set a pointer that the function or its caller frees, e.g. the result of `strdup`. Every call gets the same memory, so `free()` on it can crash the app.
- **Wrong types:** frooky trusts the types in the hook file. It doesn't detect a wrong C type, an `id` where the app expects another class, or a `~` in code that doesn't expect `null`.
- **Widely used functions:** without an `argFilter` or `callerFilter`, `set` changes every call the hook records, also those of libraries.

Record the calls without `set` first, to see the real types and values.
