# Output Format

frooky writes every recorded call as an event to `output.ndjson`, one JSON object per line. The terminal shows the status and the log messages, and [with `-e`](#printing-events-to-the-terminal) also the events. This command shows them readably, with [jq](https://jqlang.org/):

```bash
jq 'select(.type == "call")' output.ndjson
```

The file can contain passwords, keys and tokens in plain text, see [Security](./security.md#the-output-file). Once frooky is attached to the app, it overwrites the file of the last run. `-o` writes to another one.

> [!TIP]
> [Make the Events Readable](./best-practices.md#make-the-events-readable) says how a hook file gets events that show at once what happened.

<!-- TOC -->

- [What Is in an Event?](#what-is-in-an-event)
- [Records](#records)
- [Choose the Output](#choose-the-output)
  - [Printing Events to the Terminal](#printing-events-to-the-terminal)
  - [JSON Output](#json-output)
  - [Minimal Output](#minimal-output)
- [Find the Calls That Matter](#find-the-calls-that-matter)
- [Understand the Values](#understand-the-values)
- [Calls Without an Event](#calls-without-an-event)
- [Common Event Fields](#common-event-fields)
  - [`hookFiles`](#hookfiles)
  - [`objectId`](#objectid)
  - [Exceptions](#exceptions)
  - [Numbers and Null](#numbers-and-null)
- [Java Events](#java-events)
  - [Java Types in Events](#java-types-in-events)
- [Native Events](#native-events)
- [Objective-C Events (iOS)](#objective-c-events-ios)
- [Swift Events (iOS, Preview)](#swift-events-ios-preview)
- [Session Records](#session-records)
  - [`session-start`](#session-start)
  - [`hook-file`](#hook-file)
  - [`hook`](#hook)
  - [`session-end`](#session-end)
- [Tools That Read the Output](#tools-that-read-the-output)

<!-- /TOC -->

## What Is in an Event?

This hook records what an app encrypts and decrypts:

```yaml
javaClass: javax.crypto.Cipher
hooks:
  - doFinal
```

One call gives this event:

```json
{
  "id": "644615bd-f145-4d95-8ffc-2fb46c22c5e7",
  "timestamp": "2026-12-28T17:25:51.483Z",
  "type": "call",
  "kind": "java",
  "hookFiles": ["cipher.yaml"],
  "javaClass": "javax.crypto.Cipher",
  "method": "doFinal",
  "methodType": "instance",
  "objectId": "f8f7e89",
  "argsIn": [{ "type": "byte[]", "value": "Hello frooky" }],
  "returnValue": { "type": "byte[]", "value": "0x9497a5e811bc5016132bac23bf783e11" }
}
```

| You want to know                    | Look at                                                                                                                           |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Which method or function was called | `javaClass` and `method`. The other kinds of hooks have [other fields](#native-events)                                            |
| With which arguments                | `argsIn`: here the plain text                                                                                                     |
| What came back                      | `returnValue`: here the encrypted bytes. `argsOut` has buffers that the function filled, and `exception` what it threw            |
| On which object                     | `objectId`: all events with `f8f7e89` are about the same `Cipher`, e.g. the `init` with its key                                   |
| Where the call comes from           | `stackTrace`. It is only there if you turn on [stack traces](./stack-traces.md)                                                   |
| When it happened                    | `timestamp`. An event is written when the call returns, so a call that a method makes comes before the event of the method itself |
| Which hook file recorded it         | `hookFiles`                                                                                                                       |

[Common Event Fields](#common-event-fields) describes every field.

## Records

Only the lines of the type `call` are events. The others say what ran, which hooks were active and how the run ended:

| `type`                            | When                                         | Content                                                                   |
| --------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------- |
| [`session-start`](#session-start) | First line                                   | The versions, the device and the app                                      |
| [`hook-file`](#hook-file)         | The start, and each reload of a changed file | A hook file with its checksum and its `metadata`                          |
| [`hook`](#hook)                   | Each change of a hook's state                | Whether a hook is `hooked`, `waiting`, `notFound`, `skipped` or `removed` |
| [`call`](#common-event-fields)    | Each recorded call                           | The event: the method or function, its arguments and its return value     |
| [`session-end`](#session-end)     | Last line                                    | Why the run ended, how long it took, and the calls each hook recorded     |

The file starts with one line for each hook file and each hook, so the first event can be far down. A file without `session-end` is from a run that didn't end normally, e.g. because frooky was killed, or from one with [`--minimal`](#minimal-output).

A run that can't attach to the app writes nothing and keeps the file of the last run. It ends with exit code 1, also if you stop it before it is attached, so check the exit code before a script reads the file. An attached run ends with 1 too if an error stopped it or the app ended. The `timestamp` of [`session-start`](#session-start) then says whether the file is from this run.

## Choose the Output

| You want to                                 | Use                                                                        | What changes                                                                      |
| ------------------------------------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Follow the calls while the app runs         | [`-e`, `--print-events`](#printing-events-to-the-terminal), or the key `e` | The terminal shows the events too. The file stays the same                        |
| Read the file in an editor                  | [`--format json`](#json-output)                                            | One JSON array with line breaks and indentation, in `output.json`                 |
| Keep only the essentials, e.g. for a report | [`-m`, `--minimal`](#minimal-output), also with `--format json`            | Only the events, with their essential fields                                      |
| Search the file, or read it with a tool     | The default (NDJSON)                                                       | One record per line, which e.g. `jq`, Kibana, or Grafana through Loki can import  |
| Copy Java types into a Frida script         | [`--frida-types`](#java-types-in-events)                                   | `[B` instead of `byte[]`                                                          |
| See empty fields too                        | `--keep-empty-fields`                                                      | E.g. the `returnValue` of `void`, see [Common Event Fields](#common-event-fields) |

### Printing Events to the Terminal

With `-e`/`--print-events`, frooky also prints the events, but not the other records. Each event is a box that is as wide as the terminal. Press `e` while frooky runs to show or hide the events.

```text
┌─ java (instance) ────────────────────────────────────────────────────────────────────────────────┐
│ time:         2026-12-24 11:12:19.147
│ class:        org.owasp.mastestapp.MastgTest
│ method:       receiveOverloaded(java.lang.String text, int number)
│ objectId:     f7b0ec7
│
│ arguments in:
│     java.lang.String text
│       'frooky'
│     int number
│       42
│
│ returns:
│     java.lang.String
│       'frooky42'
│
│ stack trace:  org.owasp.mastestapp.MastgTest.mastgTest (MastgTest.kt:486)
│               org.owasp.mastestapp.MainActivityKt.MainScreen$lambda$4$0$0 (MainActivity.kt:101)
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
```

- `time` is in the time zone of the computer that runs frooky, while the output file has UTC.
- The box has no hook file, and doesn't say if a value has another type than the declared one.
- If events arrive faster than the terminal prints them, frooky skips the oldest ones and says how many. The output file has the skipped ones too.

### JSON Output

`--format json` writes one JSON array instead of one record per line. The records have the same fields, values and order, here with `--minimal`:

```json
[
  {
    "javaClass": "android.security.keystore.KeyProtection.Builder",
    "method": "setBlockModes",
    "objectId": "2dd3d5f",
    "argsIn": [{ "type": "java.lang.String[]", "value": ["ECB"] }],
    "returnValue": {
      "type": "android.security.keystore.KeyProtection.Builder",
      "value": "android.security.keystore.KeyProtection.Builder",
      "objectId": "2dd3d5f"
    }
  }
]
```

Nested values stay on one line up to 100 characters, and long strings aren't wrapped. The file is valid JSON after every batch of events, also if frooky is killed. Before the first record, it contains `[]`.

Tools that read one event per line, e.g. `tail -f` or a log collector, need the default format.

### Minimal Output

`-m`/`--minimal` only writes the events, without the [session records](#session-records), and only these fields, in the same structure as the full output:

| Field                                           | Difference to the full output                      |
| ----------------------------------------------- | -------------------------------------------------- |
| `javaClass`, `objcClass`, `swiftType`, `module` | None. The one that is there tells the kind of hook |
| `method`, `symbol`, `offset`                    | No `symbol` for Swift hooks                        |
| `objectId`, `objectClass`                       | None                                               |
| `argsIn`, `argsOut`, `returnValue`              | None                                               |
| `exception`, `stackTrace`                       | None                                               |

Without the time and the hook files, you can't tell when a call happened, nor which of several hook files recorded it. The example of a [Java event](#java-events) becomes:

```json
{
  "javaClass": "org.owasp.mastestapp.MastgTest",
  "method": "receiveString",
  "objectId": "c437358",
  "argsIn": [
    {
      "type": "java.lang.String",
      "name": "receivedString",
      "value": "Welcome to the first OWASP MASCon 📱❤️"
    }
  ],
  "returnValue": { "type": "java.lang.String", "value": "Welcome to the first OWASP MASCon 📱❤️" },
  "stackTrace": {
    "java": [
      "org.owasp.mastestapp.MastgTest.mastgTest (MastgTest.kt:383)",
      "org.owasp.mastestapp.MainActivityKt.MainScreen$lambda$4$0$0 (MainActivity.kt:101)"
    ]
  }
}
```

The events have no `timestamp`, and are in the order in which frooky received them. `--minimal` can't be combined with `--keep-empty-fields`, and isn't covered by the output JSON schemas, which describe the full records for tools.

## Find the Calls That Matter

These commands read the default output:

```bash
# A text, e.g. a password that you have typed into the app
grep 'secret-token' output.ndjson | jq .

# The calls of a method, or of a C function
jq 'select(.type == "call" and .method == "doFinal")' output.ndjson
jq 'select(.type == "call" and .symbol == "open")' output.ndjson

# Everything about one object
grep '"f8f7e89"' output.ndjson | jq .

# Failed calls
jq 'select(.exception or .returnValue.errno)' output.ndjson

# The events of one hook file
jq 'select(.type == "call" and (.hookFiles | index("crypto-ecb-mode")))' output.ndjson

# How often each method or function was called
jq -r 'select(.type == "call") | "\(.javaClass // .objcClass // .swiftType // .module) \(.method // .symbol // .offset)"' output.ndjson | sort | uniq -c | sort -rn

# Hooks that recorded nothing
jq -c 'select(.type == "session-end") | .hooks[] | select(.recorded == 0)' output.ndjson
```

- **While the app runs,** use `tail -f output.ndjson | jq ...`.
- **With `--format json`,** start with `.[] |`, e.g. `jq '.[] | select(.type == "call")' output.json`.
- **With `--minimal`,** the events have no `type` and no `hookFiles`, so leave these conditions out.
- **An event names the class whose code ran,** and not always the name in the hook file: with a wildcard, for an [interface, a protocol or an abstract class](./hook-declaration.md#interfaces-and-abstract-classes), and with [`includeSubclasses`](./hook-declaration.md#includesubclasses). The class of the object is in `objectClass`, if it is another one.

## Understand the Values

| You see                                            | It means                                                                                       | To change it                                                                                                                                                                                                                                                |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A `type` and a `value` inside a `value`            | The value has another type at runtime than the declared one, see [below](#common-event-fields) | -                                                                                                                                                                                                                                                           |
| `...` at the end of a text                         | It is longer than `maxLength`                                                                  | [`maxLength`](./decoders/settings.md#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values)                                                                                                                                                         |
| `"[truncated at 100]"`, `"[max depth reached]"`    | The list has more elements, or the value more levels, than frooky decodes                      | `maxItems` and `maxDepth`, in the same chapter                                                                                                                                                                                                              |
| `"0x9497a5e8..."`                                  | Bytes that aren't text, or in C the address of something that frooky doesn't know              | [`byteFormat`](./decoders/settings.md#byteformat-choose-how-byte-buffers-are-decoded). For an address, declare the [type](./hook-declaration.md#c-functions), and a [`slice`](./decoders/settings.md#slice-decode-only-the-part-with-the-data) for a buffer |
| Only a class, e.g. `"com.example.Session@75da55a"` | The object has nothing that frooky shows on its own                                            | Name its [fields or getters](./decoders/named-decoders.md)                                                                                                                                                                                                  |
| A number, e.g. `1` for a mode                      | The constant has a name that frooky doesn't know                                               | [`constant` or `bitmask`](./decoders/named-decoders.md#constant-and-bitmask-decode-named-constants)                                                                                                                                                         |
| A number in quotes, `null`                         | See [Numbers and Null](#numbers-and-null)                                                      | -                                                                                                                                                                                                                                                           |
| An argument without a `name`                       | The hook has no `params`                                                                       | Declare them [with names](./hook-declaration.md#parameters-and-return-values)                                                                                                                                                                               |
| `originalValue` next to `value`                    | A hook has changed the value                                                                   | [`set`](./set-values.md)                                                                                                                                                                                                                                    |

## Calls Without an Event

A call that a filter drops has no event. If you miss another one, look here, after [If Nothing Is Recorded](./cli.md#if-nothing-is-recorded):

| Why                                                                                                                                                                                                        | How you notice it                                                                                        | What to do                                                                                                                    |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| The hook wasn't installed yet, e.g. while the app started                                                                                                                                                  | The `timestamp` of the [`hook`](#hook) record                                                            | See [When frooky Installs Each Hook](./hook-installation-timing.md#when-frooky-installs-each-hook)                            |
| The call is part of a recorded one: a method that calls another overload of itself or `super` on the same object has one event, for the outer call, if one hook covers both                                | The inner calls count as `filtered` in [`session-end`](#session-end)                                     | Declare a hook for each of them                                                                                               |
| The call never returns, e.g. `System.exit()` in Java or an `execve` that succeeds                                                                                                                          | -                                                                                                        | In native hooks, leave out `returns` and `out` parameters: the call is then recorded on entry                                 |
| A `suspend` function of Kotlin still waits for its result                                                                                                                                                  | -                                                                                                        | The event comes with the result, or when frooky stops, see [Kotlin Functions](./hook-declaration.md#kotlin-functions)         |
| The app ended before its last events were sent                                                                                                                                                             | There is no [`session-end`](#session-end), or its `reason` is `process-terminated`                       | `-v` [saves them](./app-stability.md#if-the-app-ends-itself) if the app ends itself. The call that ends it is only in the log |
| iOS hides some calls on an iPhone without a jailbreak                                                                                                                                                      | A warning, if no call can be seen                                                                        | See [Missing Events](./ios.md#missing-events)                                                                                 |
| The app calls hooks faster than frooky can send the events. Up to 10,000 wait in the app's memory, with at most 256 MB of text. frooky first slows down the threads that record, and then drops new events | The log: `Dropped 25 events because the event queue reached its limit of 10000 events or 256 MB of text` | [Record fewer calls](./best-practices.md#keep-the-app-fast-and-stable)                                                        |
| frooky can't read the call, e.g. because of an unexpected error in a decoder. The app's call goes on                                                                                                       | The error in the log                                                                                     | Declare the value in another way, or leave it out                                                                             |
| The call is made while frooky records another one on the same thread: by frooky itself, e.g. to decode a value, or by a `toString()` of the app that frooky runs                                           | `unrecorded` in [`session-end`](#session-end)                                                            | An app can hide a call there. Hook what makes the call                                                                        |

`unrecorded` also counts the calls that frooky makes to check the hooked classes, right after it has installed the hooks. On iOS, and for further calls of the recorded Java method, the number is incomplete.

The rest of this page is for looking something up.

## Common Event Fields

Every record has an `id`, a `timestamp` and a `type`. The fields of an event always have this order. The fields that name the hooked method or function come after `hookFiles`, and depend on the kind of hook.

| Field         |       Type       | Description                                                                                                                                                                                                                                                                      |
| ------------- | :--------------: | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`          |     `string`     | Unique identifier (UUID)                                                                                                                                                                                                                                                         |
| `timestamp`   |     `string`     | When the call returned, threw or completed, in ISO 8601 UTC. ¹                                                                                                                                                                                                                   |
| `type`        |     `string`     | `call`                                                                                                                                                                                                                                                                           |
| `kind`        |     `string`     | The kind of hook: `java`, `native`, `objc` or `swift`                                                                                                                                                                                                                            |
| `hookFiles`   |    `string[]`    | The hook files whose hooks recorded the call, see [below](#hookfiles)                                                                                                                                                                                                            |
| `objectId`    |     `string`     | The object that the method was called on, see [below](#objectid). Not for native hooks                                                                                                                                                                                           |
| `objectClass` |     `string`     | The class of this object, only if it isn't `javaClass`, `objcClass` or `swiftType`, e.g. a [subclass that inherits the method](./hook-declaration.md#general-rules). In Swift also a struct or an enum that uses the code of a [protocol](./hook-declaration.md#swift-protocols) |
| `argsIn`      | `DecodedValue[]` | Arguments decoded on entry (`direction: in` or `inout`)                                                                                                                                                                                                                          |
| `argsOut`     | `DecodedValue[]` | Arguments decoded on return (`direction: out` or `inout`)                                                                                                                                                                                                                        |
| `returnValue` |  `DecodedValue`  | The return value. Native hooks only have it with [`returns`](./hook-declaration.md#parameters-and-return-values) or for a known function                                                                                                                                         |
| `exception`   |     `object`     | Only if the method threw: the `type` and the `value` of what it threw, instead of a `returnValue`, see [below](#exceptions)                                                                                                                                                      |
| `stackTrace`  |     `object`     | `java`, `native` and `skipped`, if [enabled](./stack-traces.md)                                                                                                                                                                                                                  |

¹ A native hook that has neither a return value nor `out` or `inout` parameters records the call on entry. So does a Swift hook, if its method also isn't `async` and doesn't throw.

A `DecodedValue` has the declared type, the parameter's name if it has one, and the decoded value:

```json
{ "type": "int", "name": "fd", "value": 42 }
```

A failed native call can also have an [`errno`](./decoders/settings.md#errno-add-the-error-code-of-a-failed-call):

```json
{
  "type": "int",
  "value": -1,
  "errno": {
    "number": 2,
    "name": "ENOENT",
    "message": "No such file or directory"
  }
}
```

If a value has another type at runtime than the declared one, its `value` has a `type` of its own, in Java, Objective-C and Swift, unless the hook file has a [`decoder`](./decoders/README.md#decoder-override-the-default-decoder) for this value. Each object in a list or a map of Java or Objective-C has one too, as nothing declares its type:

```json
{
  "type": "java.util.List",
  "name": "arg",
  "value": {
    "type": "java.util.ArrayList",
    "value": [
      {
        "type": "java.lang.String",
        "value": "a"
      }
    ]
  }
}
```

A value that [`set`](./set-values.md) changed also has an `originalValue`: what the caller passed or the method returned. `value` is what the app got, so a tool that only reads `value` sees what the app used, but not that frooky changed it.

```json
{ "type": "int", "name": "flags", "originalValue": 42, "value": 7 }
```

An object with the setting [`objectId: true`](./decoders/settings.md#objectid-follow-an-object) also has the [`objectId`](#objectid) of the events about it:

```json
{
  "type": "com.example.Session",
  "name": "session",
  "value": {
    "user": "anna",
    "active": true
  },
  "objectId": "75da55a"
}
```

Empty fields are left out: `argsIn` and `argsOut` without arguments, the `returnValue` of `void`, an empty `stackTrace`, and the `errno` of a call that succeeded. Decoded values are always kept, also `""`, `[]`, `{}` and `null`.

### `hookFiles`

`hookFiles` names each hook file by the `id` of its [`metadata`](./hook-files.md#metadata), or by its path as given on the command line if it has none. [`hook-file`](#hook-file) records have the `metadata` of each of them.

An event has several hook files if their hooks record the call in exactly the same way. A hook that shows the call differently, e.g. with another parameter name or decoder, has its own event, and a hook file whose filter drops the call isn't listed. See [Multiple Hooks on the Same Method or Function](./multiple-hooks.md).

### `objectId`

Events with the same `objectId` are about the same object. It is the number by which the platform itself tells objects apart:

| Hook            | `objectId` of an event                                            | Example         | The same number in                                           | None for                                                                  |
| --------------- | ----------------------------------------------------------------- | --------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------- |
| Java            | The object of the call, by its `System.identityHashCode()` in hex | `"88598fa"`     | The default `toString()`, e.g. `com.example.Session@88598fa` | Static methods                                                            |
| Native          | -                                                                 | -               | -                                                            | Every event: a C function has no object, and `address` names the function |
| Objective-C     | The receiver (`self`), by its address                             | `"0x283f2a0c0"` | The default `-description`, e.g. `<Session: 0x283f2a0c0>`    | Class methods                                                             |
| Swift (preview) | The instance of the class, by its address                         | `"0x283f2a0c0"` | `ObjectIdentifier(session)`                                  | Static methods, structs and enums                                         |

So an object can also be found in what the app logs, in a crash report or in a debugger. In a Frida script, `new ObjC.Object(ptr("0x283f2a0c0"))` is the object of an Objective-C event.

An argument or return value with the setting [`objectId: true`](./decoders/settings.md#objectid-follow-an-object) has an `objectId` too, e.g. a key that is passed to a `Cipher`. It is the same text as in the events about that object. [Decoder Settings](./decoders/settings.md#objectid-follow-an-object) says which values can have one.

Some Java objects [have one without the setting](./decoders/settings.md#objectid-follow-an-object), as the event only shows their class: those without data of their own, e.g. a `WebView`, and the return value of a method that returns the object it was called on, unless it has a text or elements, e.g. a `StringBuilder`.

- **It isn't Java's `hashCode()`,** which many classes calculate from their content: two equal keys have the same one, and that of a list changes with every element. For a class without a `hashCode()` of its own, both are the same number.
- **One run:** the same object has another `objectId` in the next run.
- **Two objects can have the same one:** on Android in rare cases, as it only has 28 bits. On iOS, a new object can get the address of one that was freed.
- **Pointers on iOS:** a native hook shows an object that is only declared as a pointer, e.g. as `void *`, by its address, which is its `objectId`.

### Exceptions

If a method or function throws, its event has an `exception` instead of a `returnValue`. The app gets the exception as without the hook. A method that catches one itself returns as usual, so its event has no `exception`. `argsOut` has the `out` parameters as they were when the exception was thrown.

```json
{
  "objcClass": "MastgObjcErrors",
  "method": "-requireToken:",
  "exception": {
    "type": "MastgTokenError",
    "value": "no token"
  }
}
```

| Hook            | `type`                                                                                                   | `value`                                                                         | Example                                                                                |
| --------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Java            | The class, e.g. `java.lang.ClassNotFoundException`                                                       | The message, e.g. `com.example.Missing`                                         | [Java](./examples/android/java/02_parameters_and_return_values/04_exceptions.yaml)     |
| Native          | The type, e.g. `std::invalid_argument`. An Objective-C exception as below                                | What a `std::exception` says, e.g. `no port`                                    | [Native](./examples/android/native/02_parameters_and_return_values/04_exceptions.yaml) |
| Objective-C     | The name, e.g. `NSInvalidArgumentException`                                                              | The reason, e.g. `'not-a-port' is no port`                                      | [Objective-C](./examples/ios/objc/02_parameters_and_return_values/04_exceptions.yaml)  |
| Swift (preview) | The type of the error, e.g. `MyApp.LoginError`, or the domain of an `NSError`, e.g. `NSCocoaErrorDomain` | Its description, for an `NSError` with the code, e.g. `Code=260 "The file ..."` | [Swift](./examples/ios/swift/02_parameters_and_return_values/04_exceptions.yaml)       |

- **`value` is missing** if the exception says nothing, e.g. a Java exception without a message or a thrown C++ `int`.
- **A native hook needs `returns` or an `out` or `inout` parameter** to record an exception. With none of them, the call is recorded when the function is entered.
- **The event of a native or Objective-C hook can come later,** also with a later `timestamp`: usually by some milliseconds, and at the latest when frooky stops. Nothing tells frooky that an exception has left a function, so it finds out by looking at the stack of the thread.
- **A function that catches an exception itself can lack its `returnValue`** in the iOS Simulator and on a jailbroken iPhone, as Frida doesn't see it return.
- **On an iPhone without a jailbreak,** only Objective-C hooks record exceptions. One that leaves a function with a native or Swift hook [ends the app](./ios.md#what-crashes-the-app). Swift errors (`throws`) aren't exceptions in this sense: Swift hooks record them there too.
- **If nothing catches the exception, it ends the app,** and the last events of native and Objective-C hooks can be lost.
- **Not tested on Android:** C++ exceptions in a library that uses the older C++ runtime of GCC (`libgcc`).

### Numbers and Null

JSON can't hold some values, so frooky writes them like this:

| Value                                    | In the event                                                                                       |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `null` of Java, `NULL` of C and `nil`    | `null`                                                                                             |
| A `float` or `double` that is no number  | Text, as the language writes it: `"NaN"` in Java, `"nan"` in C, Objective-C and Swift              |
| An infinite `float` or `double`          | Text too: `"Infinity"` and `"-Infinity"` in Java, `"inf"` and `"-inf"` in C, Objective-C and Swift |
| An integer up to 2^53, also a 64-bit one | A number, e.g. `42`                                                                                |
| An integer beyond 2^53                   | Decimal text, e.g. `"9223372036854775807"`, as many tools would round the number                   |

A field of a 64-bit type, e.g. a `long`, a `size_t` or a Swift `Int`, can therefore be a number in one event and text in another. In `jq`, `tonumber` reads both.

## Java Events

| Field            | Description                                                                                                                                                                        |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `javaClass`      | The class whose code ran, e.g. one that implements the interface in the hook file. For an inherited method, the class in the hook file, or with a wildcard the class of the object |
| `declaringClass` | The superclass that declares the method. Only for an [inherited method](./hook-declaration.md#inherited-methods)                                                                   |
| `method`         | The method, `$init` for constructors                                                                                                                                               |
| `methodType`     | `instance` or `static`                                                                                                                                                             |

```json
{
  "id": "0929f0ce-2701-429e-aa19-30bd99c272db",
  "timestamp": "2026-09-14T14:19:02.635Z",
  "type": "call",
  "kind": "java",
  "hookFiles": ["hooks.yaml"],
  "javaClass": "org.owasp.mastestapp.MastgTest",
  "method": "receiveString",
  "methodType": "instance",
  "objectId": "c437358",
  "argsIn": [
    {
      "type": "java.lang.String",
      "name": "receivedString",
      "value": "Welcome to the first OWASP MASCon 📱❤️"
    }
  ],
  "returnValue": {
    "type": "java.lang.String",
    "value": "Welcome to the first OWASP MASCon 📱❤️"
  },
  "stackTrace": {
    "java": [
      "org.owasp.mastestapp.MastgTest.mastgTest (MastgTest.kt:383)",
      "org.owasp.mastestapp.MainActivityKt.MainScreen$lambda$4$0$0 (MainActivity.kt:101)"
    ]
  }
}
```

### Java Types in Events

Events write types and classes as in Java, with the package, however the hook file writes them. `--frida-types` writes them in the [syntax of Frida](./hook-declaration.md#java-types), also in the terminal:

| In the hook file                | In the event                    | With `--frida-types`            |
| ------------------------------- | ------------------------------- | ------------------------------- |
| `"byte[]"` or `"[B"`            | `byte[]`                        | `[B`                            |
| `String` or `java.lang.String`  | `java.lang.String`              | `java.lang.String`              |
| `android.content.ClipData.Item` | `android.content.ClipData.Item` | `android.content.ClipData$Item` |

Anonymous classes, e.g. `MastgTest$run$1`, stack traces and texts in decoded values always have the names of the runtime, with `$`.

## Native Events

| Field     | Description                                                                                                             |
| --------- | ----------------------------------------------------------------------------------------------------------------------- |
| `module`  | The module of the function                                                                                              |
| `symbol`  | The symbol of the function, for hooks by `symbol`                                                                       |
| `offset`  | The offset from the module's base address, for hooks by [`offset`](./hook-declaration.md#functions-that-arent-exported) |
| `address` | The address of the function in the process                                                                              |

```json
{
  "id": "8309092a-850c-4951-92b6-3440447440d0",
  "timestamp": "2026-09-14T14:43:57.333Z",
  "type": "call",
  "kind": "native",
  "hookFiles": ["hooks.yaml"],
  "module": "libreceiveFundamentalReference.so",
  "symbol": "reverse_byte_array",
  "address": "0x763e4c3a2f10",
  "argsIn": [
    { "type": "unsigned char *", "name": "data", "value": "Welcome OWASP MASCon" },
    { "type": "int", "name": "length", "value": 20 }
  ],
  "argsOut": [{ "type": "unsigned char *", "name": "data", "value": "noCSAM PSAWO emocleW" }],
  "stackTrace": {
    "java": ["org.owasp.mastestapp.MastgTest.receiveFundamentalReferenceJNI (MastgTest.kt:-2)"],
    "native": [
      "Java_org_owasp_mastestapp_MastgTest_receiveFundamentalReferenceJNI+0x234 (libreceiveFundamentalReference.so:0x763e4c3a33b4)"
    ]
  }
}
```

## Objective-C Events (iOS)

| Field            | Description                                                                                                                                                                                                                   |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `objcClass`      | The class whose code ran, e.g. a private subclass of `NSData`. For an inherited method, the class or the [protocol](./hook-declaration.md#objective-c-protocols) in the hook file, or with a wildcard the class of the object |
| `declaringClass` | The superclass that implements the method. Only for an [inherited method](./hook-declaration.md#inherited-methods)                                                                                                            |
| `method`         | The method as in a hook file, e.g. `-setObject:forKey:`: `-` for an instance method, `+` for a class method                                                                                                                   |

```json
{
  "id": "5f0d6c47-1a43-4f5e-9a51-7f1c2e1c9b10",
  "timestamp": "2026-12-04T10:21:07.412Z",
  "type": "call",
  "kind": "objc",
  "hookFiles": ["hooks.yaml"],
  "objcClass": "NSUserDefaults",
  "method": "-setObject:forKey:",
  "objectId": "0x281c2e1c0",
  "argsIn": [
    { "type": "id", "value": { "type": "NSString", "value": "secret-token" } },
    { "type": "NSString *", "value": "authToken" }
  ]
}
```

## Swift Events (iOS, Preview)

| Field            | Description                                                                                                                                                                                                                                                                                                    |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `swiftType`      | The full name of the type whose code ran, e.g. `CryptoKit.Insecure.MD5`, with the type arguments of the call, e.g. `CryptoKit.HMAC<CryptoKit.SHA256>`. For an inherited method, the type or the [protocol](./hook-declaration.md#swift-protocols) in the hook file, or with a wildcard the class of the object |
| `declaringClass` | The superclass or the protocol that has the code of the method. Only for an [inherited method](./hook-declaration.md#inherited-methods)                                                                                                                                                                        |
| `swiftKind`      | `class`, `struct`, `enum` or `protocol`                                                                                                                                                                                                                                                                        |
| `method`         | The method with its argument labels, e.g. `authenticate(user:password:)` or `init()`                                                                                                                                                                                                                           |
| `methodType`     | `instance`, or `static` for `static` and `class` methods                                                                                                                                                                                                                                                       |
| `symbol`         | The mangled symbol without its leading `_`, which can [declare a hook](./hook-declaration.md#swift-hooks-preview). Only if the binary's symbols name it                                                                                                                                                        |

Arguments without a name in `params` are named by their label, and generic parameters have the concrete type of the call.

```json
{
  "id": "0b8e0f3e-3c39-4c0e-8f0e-6b6e0e1a2c44",
  "timestamp": "2026-12-04T10:21:07.415Z",
  "type": "call",
  "kind": "swift",
  "hookFiles": ["hooks.yaml"],
  "swiftType": "MASTestApp.MastgTest",
  "swiftKind": "struct",
  "method": "passString(_:)",
  "methodType": "static",
  "symbol": "$s10MASTestApp9MastgTestV10passStringyS2SFZ",
  "argsIn": [{ "type": "Swift.String", "value": "Hello" }],
  "returnValue": { "type": "Swift.String", "value": "Hello" }
}
```

## Session Records

These records make the output readable without the hook files and the terminal, e.g. for a tool that checks the events against rules. The examples are shortened records of one run.

### `session-start`

| Field     | Description                                                                                                         |
| --------- | ------------------------------------------------------------------------------------------------------------------- |
| `frooky`  | The version of frooky                                                                                               |
| `frida`   | The versions of Frida: `host`, `device` and the one the `agent` was built with                                      |
| `runtime` | `qjs` or `v8`, see [JavaScript Runtime](./cli.md#javascript-runtime-quickjs-or-v8)                                  |
| `device`  | `name`, `platform` (`Android` or `iOS`), and what the device reports: `os` (its version) and `arch`                 |
| `target`  | `pid`, `spawned`, and what is known of the app: `identifier`, `name`, `version` and `build`, also with Frida Gadget |

```json
{
  "id": "2d6af8e9-fbde-453b-9537-aefe42309e0e",
  "timestamp": "2026-12-22T10:57:13.473Z",
  "type": "session-start",
  "frooky": "0.13.0",
  "frida": { "host": "17.32.3", "device": "17.32.3", "agent": "17.32.3" },
  "runtime": "qjs",
  "device": { "name": "Android Emulator 5554", "platform": "Android", "os": "15", "arch": "x64" },
  "target": {
    "identifier": "value_passing_java.frooky.target.app",
    "name": "frooky: value-passing-java",
    "pid": 2567,
    "spawned": false,
    "version": "1.0",
    "build": "1"
  }
}
```

Its `timestamp` and those of `hook-file` and `session-end` are from the computer that runs frooky, all others from the device. The two clocks can differ, so the order of the lines says what came first, not the `timestamp`.

### `hook-file`

One record for each hook file at the start, and one whenever frooky applies a changed hook file, in [watch mode](./cli.md#watch-mode) or with `r`.

| Field      | Description                                                                                                                             |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `state`    | `loaded` at the start, `reloaded` for a changed version                                                                                 |
| `hookFile` | The name that [`hookFiles`](#hookfiles) of an event refers to: the `id` of the [`metadata`](./hook-files.md#metadata), or else the path |
| `path`     | The path as given on the command line, without a leading `./`                                                                           |
| `sha256`   | The checksum of the file                                                                                                                |
| `metadata` | The `metadata` of the hook file, if it has any                                                                                          |

```json
{
  "id": "8a5c1d0e-54c1-4d43-9f0e-0d6a52a0f7c3",
  "timestamp": "2026-12-22T10:57:13.474Z",
  "type": "hook-file",
  "state": "loaded",
  "hookFile": "crypto-ecb-mode",
  "path": "hooks/ecb_mode.yaml",
  "sha256": "ed7df8354f46254f3890c66f53e7bbe9732d8b4fb6ec594dcdad7420240f4717",
  "metadata": {
    "id": "crypto-ecb-mode",
    "name": "Block Cipher in ECB Mode (Android)",
    "platform": "Android",
    "tags": ["MASVS-CRYPTO-1", "CWE-327"],
    "version": 1,
    "severity": "high",
    "references": ["https://cwe.mitre.org/data/definitions/327.html"]
  }
}
```

- **The last record of a `path` is the current version.** The `path` stays the same, while `hookFile` changes with the `id` of the `metadata`.
- **The [`hook`](#hook) records of a reload follow it,** and show which hooks were removed and added. A few events from just before the reload can come after it too.
- **A file that isn't applied has no new record,** e.g. an invalid one, or one in which only comments changed.

### `hook`

One record for each hook, whenever its state changes. A hook is named by the same fields as its events, e.g. `javaClass`, `method` and `methodType`, plus `params` with the types of the overload for Java and Swift. A hook that isn't installed is named as the hook file declares it, which can be a pattern.

| Field      | Description                                                                              |
| ---------- | ---------------------------------------------------------------------------------------- |
| `state`    | See below                                                                                |
| `hookFile` | The hook file of the hook, named as in [`hookFiles`](#hookfiles)                         |
| `kind`     | `java`, `native`, `objc` or `swift`                                                      |
| `waitsFor` | For `waiting`: the class, module or implementation of a method that isn't loaded yet     |
| `reason`   | For `skipped`, and for `notFound` if frooky can say more than that the hook wasn't found |

| `state`    | Meaning                                                                                                                                                                        |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `hooked`   | Installed: calls from here on are recorded. One record per overload or matched method                                                                                          |
| `waiting`  | Its class or module, or a class that implements the method, isn't loaded yet. When it loads, `hooked` follows, or `notFound` if it has no such method or function              |
| `notFound` | The class has no such method, or none with the declared `params`, or the module has no such function. A warning in the log says why                                            |
| `skipped`  | frooky doesn't install it, e.g. a [blocked function](./app-stability.md#blocked-functions), or a hook with a filter or a `slice` that doesn't fit the value. `reason` says why |
| `removed`  | The hook file no longer declares it, see [watch mode](./cli.md#watch-mode)                                                                                                     |

```json
{
  "id": "5bb918da-6dbf-4bad-9db9-5b9cd7f7bbfb",
  "timestamp": "2026-12-22T10:57:12.312Z",
  "type": "hook",
  "state": "hooked",
  "hookFile": "crypto-ecb-mode",
  "kind": "java",
  "javaClass": "javax.crypto.Cipher",
  "method": "getInstance",
  "methodType": "static",
  "params": ["java.lang.String"]
}
```

### `session-end`

| Field      | Description                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reason`   | `user-interrupt` (`q`, `^C` or SIGTERM), `error`, why Frida lost the app, e.g. `process-terminated`, or `stopped` if frooky ended for another reason                                                                                                                                                                                                                                                                 |
| `message`  | The text of an error or a crash                                                                                                                                                                                                                                                                                                                                                                                      |
| `duration` | Seconds since frooky attached to the app                                                                                                                                                                                                                                                                                                                                                                             |
| `hooks`    | Each hook as in its last [`hook`](#hook) record, with the number of calls that it `recorded`, that its filters dropped (`filtered`, counted as in the [hook statistics](./cli.md#hook-statistics)), and that were made while frooky recorded another call (`unrecorded`, only if there were any), see [Calls Without an Event](#calls-without-an-event). This field is missing if the app is gone or doesn't respond |

```json
{
  "id": "0635fe3e-9bc5-48aa-bb57-bf6803fea268",
  "timestamp": "2026-12-22T10:57:15.791Z",
  "type": "session-end",
  "reason": "user-interrupt",
  "duration": 2.365,
  "hooks": [
    {
      "hookFile": "crypto-ecb-mode",
      "kind": "java",
      "javaClass": "javax.crypto.Cipher",
      "method": "getInstance",
      "methodType": "static",
      "params": ["java.lang.String"],
      "state": "hooked",
      "recorded": 0,
      "filtered": 1
    }
  ]
}
```

A call that several hook files record in the same way is one event, and counts as `recorded` for each of their hooks.

## Tools That Read the Output

- **JSON schemas:** [`frooky-output-ndjson.schema.json`](./schema/frooky-output-ndjson.schema.json) describes one line of the default output, [`frooky-output-json.schema.json`](./schema/frooky-output-json.schema.json) the array of `--format json`.
- **Is the recording complete?** It has a [`session-end`](#session-end) with the `reason` `user-interrupt`, and a `hooked` record for each hook that you need. The log says whether events were [dropped](#calls-without-an-event).
- **frooky doesn't rate what it records.** A tool can take the `severity` and the `tags` of an event from the `metadata` of its [`hook-file`](#hook-file) record. [Design Goals](./design-goals.md#tools-that-read-the-events) has ideas for such tools, e.g. a viewer, or a scanner that reports risks.
