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

[`value`](./output.md#common-event-fields) is what the app got, as in every event, and `originalValue` what the caller passed. Only a value that frooky changed has an `originalValue`.

[Java](./java-hook-declaration.md), [native](./native-hook-declaration.md) and [Objective-C](./objc-hook-declaration.md) hooks set values. A [Swift hook (preview)](./swift-hook-declaration.md) sets numbers, `Bool` and `String`, see [Swift](#swift).

## What `set` Writes

The YAML value decides what frooky builds, and the declared type decides whether it fits:

| YAML                                    | Java                                                                  | Native (C)                                                      | Objective-C                                                |
| --------------------------------------- | --------------------------------------------------------------------- | --------------------------------------------------------------- | ---------------------------------------------------------- |
| `7`, `-1`                               | `int`, `long`, `short`, `byte`, and the boxed classes                 | every integer type, e.g. `int`, `size_t`                        | `NSInteger`, `int`, `long`, and the other C integers       |
| `0.5`                                   | `double`, `float`                                                     | `double`, `float`                                               | `double`, `float`, `CGFloat`                               |
| `true`, `false`                         | `boolean`                                                             | `bool`                                                          | `BOOL`                                                     |
| `"text"`                                | `java.lang.String`, `java.lang.StringBuilder`, `char` (one character) | a pointer to characters or bytes, as a C string, or a `jstring` | `NSString`, `NSMutableString`, or a `char *` as a C string |
| `~`                                     | `null`, for every object type                                         | `NULL`, for every pointer                                       | `nil`, for every object and pointer                        |
| `{ hex: "0f23" }`, `{ base64: "AAEC" }` | `byte[]`, `java.nio.ByteBuffer`                                       | the bytes behind a pointer, or a `jbyteArray`                   | `NSData`, `NSMutableData`, or the bytes behind a `char *`  |
| `[1, 2, 3]`                             | An array of primitives or of `String`, also nested, e.g. `int[][]`    | the numbers behind a pointer                                    | `NSArray`, its elements as in this table                   |
| `{ Host: x }`                           | `java.util.Map` with strings only, `android.os.Bundle`                | -                                                               | `NSDictionary` with `NSString` keys                        |

Hex accepts `0f23`, `0x0f23` and `x0f23`.

Whole numbers are exact up to the full 64 bits, e.g. `0xffffffffffffffff` for a `uint64_t`. An unsigned 64-bit type also takes `-1` for all bits.

- **An object type** takes the value that fits it: a `java.lang.Object` or an `id` takes a string, a number or a boolean, in Objective-C as an `NSString` or `NSNumber`.
- **frooky can't build an object of another class,** e.g. a `java.security.Key`, an `NSURL`, a block, or a struct passed by value. A URL can often be set as the text that the app creates it from, e.g. on `Uri.parse` or `+[NSURL URLWithString:]`.
- **An object is a new one,** so what the method changes in it, e.g. in a `StringBuilder`, doesn't reach the caller. A `java.nio.ByteBuffer` starts at position 0 and isn't a direct buffer.

In Objective-C hooks:

- **A parameter:** the value has to fit the class that the hook declares, so a number on an `NSString *` logs a warning.
- **The return value** has no declared class, usually `id`. frooky can't check it, and an app that gets another class than it expects crashes.
- **A list or a map** can't contain `~`.

## Pointers

Text, bytes or numbers set on a pointer become memory. The hook's [`direction`](./decoders/settings.md#direction-declare-the-time-of-decoding) says where frooky puts it:

| `direction`    | frooky writes                                                                                       | When                                                            | The caller's own buffer                         |
| -------------- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ----------------------------------------------- |
| `in` (default) | Into memory of its own, with a `0` byte at its end, and passes this pointer instead of the caller's | Before the call                                                 | Stays as it is                                  |
| `inout`        | Into the memory that the caller passed                                                              | Before the call                                                 | Changes, and the caller reads it after the call |
| `out`          | Into the memory that the caller passed                                                              | After the call, which changes what the event shows in `argsOut` | Changes, and the caller reads it after the call |

- **With `in`,** the value can have any length. Every call gets the same bytes, also if the function changed them in an earlier one.
- **With `inout` and `out`,** frooky writes as many bytes as the value has. A write into read-only memory, e.g. a string literal, fails with a warning.
- **The length counts:** see [Danger Zone](#danger-zone) for a value that is longer or shorter than the caller's.

A list of whole numbers fills the array in the width of the type the pointer points at, e.g. 4 bytes an `int`, and each number has to fit that type. Text gets a `0` byte at its end, as a C string.

In Objective-C hooks, a `char *` or another pointer that isn't an object only takes text, bytes or `~`, always as memory of frooky's own.

## Swift

A [Swift hook (preview)](./swift-hook-declaration.md) takes these values, for parameters and for `returns`:

| YAML            | Swift                                                                                         |
| --------------- | --------------------------------------------------------------------------------------------- |
| `7`, `-1`       | `Int`, `UInt` and those of 8 to 64 bits, and the enums and option sets that Swift gets from C |
| `0.5`           | `Double`, `Float`, `CGFloat`                                                                  |
| `true`, `false` | `Bool`                                                                                        |
| `"text"`        | `String`                                                                                      |
| `~`             | `nil`, for an Optional of these types                                                         |

- **An `inout` parameter** changes before the call, and with `direction: out` after it.
- **An `async` method** takes other arguments, but its result can't be set.
- **Any other type,** e.g. `Data`, an array, a struct or a class, logs a warning, and so does an argument that Swift passes on the stack: usually the ninth number or later.

## Where `set` Applies

- **Only to the calls the hook records.** An [`argFilter`](./event-filters.md#argument-filters) or [`callerFilter`](./event-filters.md#filter-by-caller) also decides which calls are changed, and a filter always compares the value the caller passed.
- **A [`returnFilter`](./event-filters.md#return-filters) only decides about `set` on `returns`**, e.g. `returns: { returnFilter: { equals: false }, set: true }`. `set` on a parameter applies before the call, so it also changes the calls that the `returnFilter` drops, which have no event.
- **A value passed by value needs `direction: in`.** The caller passes it before the call, so frooky logs a warning for `set` with `direction: out` on anything but a pointer. In Objective-C hooks, it does so for every parameter.
- **`set` on `returns` replaces only the value the caller gets.** The method or function still runs, so what it writes or sends still happens.
- **Of several hooks on the same method**, the last one in the file order that sets a value wins, and every event shows its own pair of values.

If the declared type can't take the value, frooky logs a warning once and records the call unchanged, so a wrong `set` never changes the app silently.

Anything beyond a fixed value is a [non-goal](./design-goals.md#non-goals) and belongs in [your own script](./cli.md#custom-scripts).

Examples: [`android/java/10_set_values/`](./examples/android/java/10_set_values/), [`android/native/10_set_values/`](./examples/android/native/10_set_values/), [`ios/objc/10_set_values/`](./examples/ios/objc/10_set_values/), [`ios/swift/10_set_values/`](./examples/ios/swift/10_set_values/).

## When frooky Stops

When frooky stops, or [watch mode](./cli.md#watch-mode) removes the hook, new calls get their original values again. What `set` changed before that stays:

- **Values that the app keeps,** e.g. the result of a check in a field, or a text that it wrote to a file.
- **Buffers of the app** that frooky wrote into with `direction: inout` or `out`.
- **Memory of frooky's own** that a pointer or a Swift `String` was set to. frooky never frees it, so a pointer that the app keeps stays valid.

Restart the app to clear what it keeps in memory. What it saved, e.g. in a file or in its preferences, is still there after that.

## Danger Zone

frooky writes the value that the hook file asks for. It checks whether the value fits the declared type, but not whether the app can handle it, so a `set` can crash the app, corrupt its memory or change its data. Take special care with:

- **Length:** if another parameter has the length of the value, set it too, in bytes and not in characters: `ü` has two in UTF-8. The function reads as many bytes as this parameter says, also past the end of a shorter value.
- **Buffer size:** with `direction: inout` or `out`, a value longer than the caller's buffer overwrites what follows it, see [Pointers](#pointers).
- **Freed pointers:** don't set a pointer that the function or its caller frees, e.g. the result of `strdup`. Every call gets the same memory, so `free()` on it can crash the app.
- **Null:** `~` can crash code that doesn't expect it.
- **Declared types:** frooky trusts the types in the hook file. It doesn't detect a wrong C type, or an `id` where the app expects another class.
- **Widely used functions:** without an `argFilter` or `callerFilter`, `set` changes every call the hook records, also those of libraries.

Record the calls without `set` first, to see the real types and values.
