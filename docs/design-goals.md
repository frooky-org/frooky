# Design Goals

What frooky is used for, what it is intended to be, and how it should get there. New features are decided by these goals.

<!-- TOC -->

- [Hook Files for Known Vulnerabilities](#hook-files-for-known-vulnerabilities)
- [Use Cases](#use-cases)
  - [Tools That Read the Events](#tools-that-read-the-events)
- [Goals](#goals)
  - [Structured Input and Output](#structured-input-and-output)
  - [Handle Known Quirks and Pitfalls](#handle-known-quirks-and-pitfalls)
  - [Readable Hook Files](#readable-hook-files)
  - [Get What You Expect](#get-what-you-expect)
  - [Reusable Hook Files](#reusable-hook-files)
  - [Simple by Default, Detailed When Needed](#simple-by-default-detailed-when-needed)
  - [Use the Standards of the Platform](#use-the-standards-of-the-platform)
  - [Tested on the Supported Platforms](#tested-on-the-supported-platforms)
- [Non-Goals](#non-goals)

<!-- /TOC -->

## Hook Files for Known Vulnerabilities

Many vulnerabilities of mobile apps show in calls to the platform. This hook file finds weak encryption:

```yaml
hookCollections:
  - javaClass: javax.crypto.Cipher
    hooks:
      - getInstance
```

If an event has `AES/ECB/PKCS5Padding`, the app uses a weak mode. The hook file names no app, so it works for all of them.

frooky is made for collecting such files, one or more per vulnerability. The demos of the [OWASP MASTG](https://mas.owasp.org/MASTG/demos/) are the first ones: each has an app with the vulnerability and a way to find it, and frooky is one of the tools for that.

Some vulnerabilities only show in several calls: a class decrypts a token with a key from the Keystore, a native library compresses it, and minutes later another class writes it to a public file. One hook file should be able to describe all of this, across classes, modules and languages. The events have the time, the object, the values and, if enabled, the [stack trace](./stack-traces.md) of each call, so they show what belongs together.

With enough of these files, a tester runs all of them against an app instead of writing the same hooks again. An AI agent can do the same, and so can an automatic scanner that [checks the events with rules](#tools-that-read-the-events).

## Use Cases

frooky records what an app does at runtime. It is made for the public APIs of the platform. Internals of an app or a library can be hooked too: classes and methods by their name, and native functions by any symbol that a module exports or by [`offset`](./hook-declaration.md#functions-that-arent-exported). frooky has no hooks for Dart (Flutter) or JavaScript (React Native), but it records the calls that such code makes to the methods and functions of the platform.

In a way, frooky is syntactic sugar for [Frida](https://frida.re/): a hook file declares in a few lines what would otherwise be a Frida script, see [frooky for Frida Users](./frida-users.md). It adds more than a shorter syntax, though: it decodes the values, writes structured events and handles [known pitfalls](#handle-known-quirks-and-pitfalls) of hooking.

The [goals](#goals) follow from what these use cases need.

| Use case                         | How frooky is used                                                                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Penetration test**             | Hook a method or function with a few lines, and see when the app calls it and with which arguments.                                              |
| **Vulnerability scan**           | Run [hook files for known vulnerabilities](#hook-files-for-known-vulnerabilities) against an app, and search the events for them.                |
| **Development**                  | Check what your own app really does at runtime, e.g. which algorithm a library ends up using or what an SDK stores.                              |
| **Reproducible test**            | A hook file and its events describe a test that others can repeat, e.g. the demos of the [OWASP MASTG](https://mas.owasp.org/MASTG/).            |
| **Privacy and SDK review**       | [Stack traces](./stack-traces.md) and [caller filters](./event-filters.md#filter-by-caller) show which library of an app reads which data.       |
| **Malware analysis**             | Record how a sample interacts with the platform and its APIs, e.g. which files it opens, what it encrypts and where it connects to.              |
| **Hooks written by an AI agent** | With the [skill for AI agents](../skills/frooky/SKILL.md), a coding agent writes the hook file for a question, runs frooky and reads the events. |

Malware often detects Frida, checks its own integrity or is obfuscated, and it can [change what frooky records](./security.md#the-app-is-not-trusted). Bypassing such checks isn't the focus of frooky, see the [non-goals](#non-goals): load [your own script](./cli.md#custom-scripts) with `-l` for it.

### Tools That Read the Events

Other tools can write the hook files and read the events. frooky itself doesn't [judge what it records](#non-goals).

These are ideas for such tools, not parts of frooky: a **vulnerability scanner** (DAST) runs [hook files for known vulnerabilities](#hook-files-for-known-vulnerabilities), and has rules that find patterns in the events, e.g. plaintext or a weak cipher. A **check in CI** uses the same rules, as pass or fail for every build of an app. An **event viewer** shows a timeline of the events while the app runs.

For such tools, a hook file describes itself in its [`metadata`](./hook-files.md#metadata), e.g. with an `id`, `tags` and a `severity`. The output passes it on, names the hook files of every event and says which hooks were active, see [Records](./output.md#records).

## Goals

### Structured Input and Output

This is the main goal. The input is a declaration of what to record, the output is data that other tools can process.

Hook files follow a [JSON schema](./schema/frooky-config.schema.json), and are checked before frooky connects to the device. Events have a [documented structure](./output.md), which is the same for every hook of a kind, and by default one line each, so tools can read them while frooky is running.

### Handle Known Quirks and Pitfalls

Hooking changes the process of an app and can crash or hang it, which makes the result of a test uncertain. frooky should avoid such crashes. To write a hook, a user shouldn't need to know when classes load, how ART or iOS run an app, or which calls are unsafe to hook. frooky should handle as much of this as possible, in one place.

| Problem                                                  | Approach                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The class or library isn't loaded yet                    | Wait for it, and hook it when [it loads](./hook-installation-timing.md)                                                                                                                                                                                                                                                     |
| Walking the stack would crash or hang the app            | [Leave out the unsafe frames](./stack-traces.md#skipped-stack-traces), and record the reason                                                                                                                                                                                                                                |
| The hook itself would break the app                      | [Skip the hook](./app-stability.md#blocked-functions) if the function or method is known for it                                                                                                                                                                                                                             |
| The hook's own code calls the hooked method              | Run the method without the hook                                                                                                                                                                                                                                                                                             |
| The value is large, nested or contains itself            | [Limit](./decoders/settings.md#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values) how much is decoded                                                                                                                                                                                                           |
| Reading a value would change the app or run its code     | [Read it in another way](./under-the-hood/java.md#decoding-without-side-effects), e.g. a field instead of a method. On its own, frooky only runs the code of the app that gives the text of an object, e.g. `toString()`. Only the user can ask for a [`call`](./decoders/named-decoders.md#call-call-methods-of-an-object) |
| An iPhone without a jailbreak doesn't allow code changes | Use [other ways to hook](./ios.md#why-an-iphone-without-a-jailbreak-is-different) where they exist                                                                                                                                                                                                                          |

What frooky can't solve, it should report: a hook that isn't found, waits or is skipped is logged.

### Readable Hook Files

Reading a hook file should be enough to understand what it records, without knowledge of Frida or of frooky's code.

```yaml
javaClass: android.content.Intent
hooks:
  - method: setFlags
    params:
      - [int, flags, { decoder: { bitmask: { names: "FLAG_GRANT_*" } } }]
```

So types and names are written as in the documentation of the platform, e.g. `byte[]`, `const char *` or `-setObject:forKey:`. A hook file says what to record. How to install the hook and read the values is left to frooky.

### Get What You Expect

A hook should record the calls that a developer expects from reading it: every call that runs the method in the hook file, and no others.

A hook file names a class and a method. Finding the class that has the code, e.g. a superclass or a private class of the platform, [is left to frooky](./hook-declaration.md#general-rules). What the names don't say has to be written, e.g. [`includeSubclasses`](./hook-declaration.md#includesubclasses). frooky also leaves out no calls on its own, e.g. those that Android makes itself: whoever writes the hook file chooses the [filter](./event-filters.md).

### Reusable Hook Files

A hook file should describe an API, and work with every app that uses this API.

Hook files contain [no code](./security.md#hook-files-are-data), so they can be shared and reviewed. One run can combine several of them, also with hooks on the same method or function. Hooks by name are preferred, because an `offset` fits only one build of a library.

### Simple by Default, Detailed When Needed

A hook should be quick to write, e.g. during a penetration test or while exploring an app. When a task needs more, the same hook can be extended step by step, without switching to another format.

- **Simple:** [short forms](./hook-declaration.md#structure), where `- doFinal` is a complete hook, wildcards, defaults for all settings, and [watch mode](./cli.md#watch-mode).
- **Detailed:** declared parameters and overloads, [filters](./event-filters.md), and [decoder settings](./decoders/settings.md) for single values.

### Use the Standards of the Platform

A hook should be written from the official specification of an API, and its types should be enough for frooky to decode as much of the call as possible. Values should be shown by their meaning where the platform defines one, e.g. as the name of a constant and not as its number.

For example, the specification of [`getnameinfo`](https://pubs.opengroup.org/onlinepubs/9799919799/functions/getnameinfo.html), which looks up the host name of an address, is:

```c
int getnameinfo(const struct sockaddr *restrict sa, socklen_t salen,
                char *restrict node, socklen_t nodelen,
                char *restrict service, socklen_t servicelen, int flags);
```

A hook declares the parameters with the same types. The last ones can be left out:

```yaml
module: libc.so
hooks:
  - symbol: getnameinfo
    params:
      - [const struct sockaddr *restrict, sa]
      - [socklen_t, salen]
      - [char *restrict, node, { direction: out }]
    returns: int
```

frooky knows `struct sockaddr`, so the event shows the address as `"127.0.0.1:443"` and the name as `"localhost"`, without a decoder. Only `direction: out` has to be added, as the types don't say that the function writes `node`.

frooky comes with a set of such [known types](./decoders/native.md#known-structs), and also of [known functions](./known-functions.md), whose parameters it has from the system headers. A hook on one of these, also on `getnameinfo`, needs no declaration at all:

```yaml
module: libc.so
hooks:
  - symbol: connect
```

This shows the address in the same way, the file descriptor with its socket, and the `errno` of a failed call, e.g. `ECONNREFUSED`.

frooky also has [decoders](./decoders/README.md) for common classes and data types of Java, Android, Foundation, Swift and C, and the [names of constants](./decoders/named-decoders.md#constant-and-bitmask-decode-named-constants) from the Java class, the iOS SDK or the system headers. A [`decoder`](./decoders/README.md#decoder-override-the-default-decoder) in the hook file is only needed for what a type doesn't say, e.g. that an `int` is a file descriptor.

What has no common definition, e.g. the meaning of an app's own numbers, belongs in the hook file.

### Tested on the Supported Platforms

The behavior of a hook depends on the operating system, its version and the architecture. Tests should run where the hooks run.

So the agent tests run inside an app on a device, an Android emulator or the iOS Simulator, and the integration tests run frooky against [target apps](../tests/target-apps/README.md) made for this purpose. Only the tests of the command line, the hook files and the output need no device.

See [Supported Platforms](../README.md#supported-platforms) for the Android and iOS versions.

## Non-Goals

- **Bypassing protections.** frooky can record that an app checks for root or Frida, and [which call ended the app](./app-stability.md#if-the-app-ends-itself). Hiding Frida, disabling certificate pinning or removing anti-tampering is left to [your own script](./cli.md#custom-scripts).
- **Deobfuscation.** frooky hooks the names and offsets in the hook file. In an obfuscated app, they have to be found with other tools first.
- **Judging the events.** frooky records that an app encrypts with `AES/ECB/PKCS5Padding`. Whether this is a finding is decided by whoever reads the events: a person, or a [tool with rules](#tools-that-read-the-events), which is a project of its own.
- **Complex instrumentation.** A hook file can [set](./set-values.md) an argument or a return value to a fixed value, but frooky is meant to record. Anything beyond that, e.g. a value computed from the others, a call that isn't made at all, or a patched class, belongs in [your own script](./cli.md#custom-scripts).
- **Replacing workbench tools.** frooky records what you declare in a hook file, and works well next to an interactive tool with which you explore an app.
