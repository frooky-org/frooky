# Documentation

Start with the [README](../README.md) and the [examples](./examples/README.md).

<!-- TOC -->

- [General](#general)
- [Platforms](#platforms)
- [Languages](#languages)
- [Background](#background)

<!-- /TOC -->

## General

What applies to every platform and language.

| Page                                                      | Content                                                                                                    |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| [frooky for Frida Users](./frida-users.md)                | Frida's calls and their hook-file equivalents                                                              |
| [Hook Files](./hook-files.md)                             | Structure, `metadata`, `types`, the kinds of hooks, all settings and which one wins                        |
| [Best Practices](./best-practices.md)                     | The rules for a good hook file: what to hook, readable files and events, less noise, fast and stable hooks |
| [Multiple Hooks](./multiple-hooks.md)                     | Several hooks on the same method or function                                                               |
| [Skill for AI agents](../skills/README.md)                | A skill with which AI agents write hook files                                                              |
| [Decoders](./decoders/README.md)                          | The guide: what a decoder is, how frooky chooses one, and how you choose and configure it                  |
| [Named Decoders](./decoders/named-decoders.md)            | What each decoder does: `string`, `hex`, `sha256`, `fields`, `call`, ...                                   |
| [Decoder Settings](./decoders/settings.md)                | `direction`, `slice`, `maxLength`, `byteFormat`, `objectId`, `errno`, ...                                  |
| [Set Values](./set-values.md)                             | `set`: give the app another value                                                                          |
| [Event Filters](./event-filters.md)                       | `argFilter`, `returnFilter`, `callerFilter`: record only some calls                                        |
| [Stack Traces](./stack-traces.md)                         | `javaStackTrace`, `nativeStackTrace`: where a call comes from                                              |
| [frooky and App Stability](./app-stability.md)            | Low-level and blocked functions, and what to do if the app gets slow, crashes or closes                    |
| [Hook Installation Timing](./hook-installation-timing.md) | When frooky installs each hook, `targetReady`, `installEarly`, `--delay`                                   |
| [Performance](./performance.md)                           | How long hooks take, and how many events per second frooky can record                                      |
| [Command Line](./cli.md)                                  | Options, keys, watch mode, custom scripts                                                                  |
| [Output Format](./output.md)                              | The fields of the events, and the output formats                                                           |
| [Security](./security.md)                                 | What frooky trusts, and what it doesn't                                                                    |

## Platforms

| Platform    | Setup and limits                  | Examples                                   |
| ----------- | --------------------------------- | ------------------------------------------ |
| **Android** | [frooky on Android](./android.md) | [`examples/android/`](./examples/android/) |
| **iOS**     | [frooky on iOS](./ios.md)         | [`examples/ios/`](./examples/ios/)         |

## Languages

| Language             | Platforms    | Hooks                                                                                 | Decoders                                   | Internals                                                                                                                                                                     |
| -------------------- | ------------ | ------------------------------------------------------------------------------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Java / Kotlin**    | Android      | [Java hooks](./java-hook-declaration.md)                                              | [Java decoders](./decoders/java.md)        | [Java hooks](./under-the-hood/java.md)                                                                                                                                        |
| **Native (C / C++)** | Android, iOS | [Native hooks](./native-hook-declaration.md), [known functions](./known-functions.md) | [Native decoders](./decoders/native.md)    | [Native hooks](./under-the-hood/native.md)                                                                                                                                    |
| **Objective-C**      | iOS          | [Objective-C hooks](./objc-hook-declaration.md)                                       | [Objective-C decoders](./decoders/objc.md) | [Objective-C hooks](./under-the-hood/objc.md)                                                                                                                                 |
| **Swift (preview)**  | iOS          | [Swift hooks](./swift-hook-declaration.md)                                            | [Swift decoders](./decoders/swift.md)      | [Swift hooks](./under-the-hood/swift.md), [calling convention](./swift-abi.md), [measurements](./swift-abi/README.md), [bridge workarounds](./under-the-hood/swift-bridge.md) |

## Background

You don't need these pages, nor the column "Internals" above, to use frooky, to write hook files or to read the output.

| Page                                         | Content                                                                                                                                                                                                                           |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Design Goals](./design-goals.md)            | Use cases, goals and non-goals, and how frooky pursues them                                                                                                                                                                       |
| [Under the Hood](./under-the-hood/README.md) | Optional: how frooky works internally. Also: [decoders](./under-the-hood/decoders.md), [events](./under-the-hood/events.md), [scripts and runtimes](./under-the-hood/runtime.md), [measurements](./under-the-hood/performance.md) |
| [Development](./develop.md)                  | Building, testing and extending frooky, and the checks before a release                                                                                                                                                           |
