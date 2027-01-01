# Hook File Examples

Each folder shows one topic, and each file one feature, with the events it produces in its `# Expected` comments.

| Hooks            | Examples                               | Target app                                                                                                                |
| ---------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Java (Android)   | [`android/java/`](./android/java/)     | [`value-passing-java`](../../tests/target-apps/android/value-passing-java/)                                               |
| Native (Android) | [`android/native/`](./android/native/) | [`value-passing-native`](../../tests/target-apps/android/value-passing-native/)                                           |
| Objective-C      | [`ios/objc/`](./ios/objc/)             | [`value-passing`](../../tests/target-apps/ios/value-passing/)                                                             |
| Native (iOS)     | [`ios/native/`](./ios/native/)         | `value-passing`                                                                                                           |
| Swift (preview)  | [`ios/swift/`](./ios/swift/)           | `value-passing`, and [`value-passing-release`](../../tests/target-apps/ios/value-passing-release/) for `08_stripped_apps` |

**To start your own hook file, take the example of the feature you need.** Hooks on public APIs, such as `java.io.FileOutputStream`, libc's `read` or `CryptoKit`, work with any app that uses them. Others hook the target app's own code, e.g. `org.owasp.mastestapp.MastgTest`, most of them for iOS: replace these names with those of your app. Leave out what fits only the target app, e.g. a `callerFilter` with its package or library. [Best Practices](../best-practices.md) has the rules for a good hook file.

## Topics

A ✅ means that there are examples for this kind of hook. A ❌ only means that there are none, not that the feature doesn't work.

| Folder                            | Java | Native (Android) | Objective-C | Native (iOS) | Swift (preview) | Shows                                                                                                                                           |
| --------------------------------- | :--: | :--------------: | :---------: | :----------: | :-------------: | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `01_basic_hooking`                |  ✅  |        ✅        |     ✅      |      ✅      |       ✅        | Hooks by name, symbol, offset or pattern, overloads, constructors, inherited methods, subclasses, nested types, class loaders, Kotlin functions |
| `02_parameters_and_return_values` |  ✅  |        ✅        |     ✅      |      ✅      |       ✅        | Named and output parameters (`direction`), return values, exceptions, `async` methods                                                           |
| `03_decoders`                     |  ✅  |        ✅        |     ✅      |      ✅      |       ✅        | What frooky decodes on its own, named decoders (`decoder`), `errno`, `objectId`, `types`                                                        |
| `04_decoder_settings`             |  ✅  |        ✅        |     ✅      |      ✅      |       ✅        | `maxItems`, `maxLength`, `maxDepth`, `argFilter`, `returnFilter`, `slice`, `byteFormat`                                                         |
| `05_hook_settings`                |  ✅  |        ✅        |     ✅      |      ✅      |       ✅        | Stack traces, `callerFilter`, low-level functions such as `open`                                                                                |
| `06_settings_precedence`          |  ✅  |        ✅        |     ✅      |      ❌      |       ✅        | Settings of a file, hook collection, hook, parameter and return value                                                                           |
| `07_multiple_hooks`               |  ✅  |        ✅        |     ✅      |      ❌      |       ✅        | Several hooks on one method or function                                                                                                         |
| `08_early_hooking`                |  ✅  |        ✅        |     ❌      |      ❌      |       ❌        | Spawn (`-f`) vs. attach, hooks while a library loads, `installEarly`                                                                            |
| `08_stripped_apps`                |  ❌  |        ❌        |     ❌      |      ❌      |       ✅        | What still works in a release build: Apple's APIs, methods of Apple's protocols, `@objc` methods, offsets                                       |
| `09_custom_scripts`               |  ❌  |        ✅        |     ✅      |      ❌      |       ❌        | Your own Frida script with `-l`: a crash report, a return value the script changes                                                              |
| `10_set_values`                   |  ✅  |        ✅        |     ✅      |      ❌      |       ✅        | [`set`](../set-values.md): give the app another value than the caller passed, also bytes and text                                               |

## Running an Example

With an app of your own, you only need the file of the example. To run it with its target app, clone this repository and build both, see [Requirements](../develop.md#requirements) and [Setup](../develop.md#setup). Start frooky, and press "Start" in the target app once the status bar shows `# Hooks`, see [While frooky Runs](../cli.md#while-frooky-runs).

**Android**, with a device or emulator that runs `frida-server`, see [frooky on Android](../android.md#rooted-device-or-emulator):

```bash
uv run scripts/target_apps.py build -p android value-passing-java
uv run scripts/devices.py install value-passing-java
uv run frooky -U -f value_passing_java.frooky.target.app docs/examples/android/java/01_basic_hooking/01_hook_by_name.yaml -e
```

**iOS Simulator**, on a Mac:

```bash
uv run scripts/target_apps.py build -p ios value-passing
uv run scripts/devices.py install --platform ios value-passing
uv run frooky -f value_passing.frooky.target.app docs/examples/ios/objc/01_basic_hooking/01_hook_by_name.yaml -e
```

For an iPhone or Frida Gadget, see [frooky on iOS](../ios.md).

## How the Examples Are Tested

- **The host unit tests** check that every example is a valid hook file.
- **The integration tests** for [Android](../../tests/host/integration/android/test_examples.py) and [iOS](../../tests/host/integration/ios/test_examples.py) check that the hooks of the examples are found in the target apps. They leave out the crash example, and an `offset` that doesn't fit the tested build.
- **The agent tests** check how values are recorded.
- **`scripts/record_examples.py`** compares the `# Expected` comments with the events of a run. Run it with `-k` after you change an example or its app.

To add an example, follow the [rules for examples](../../.agents/skills/write-docs/SKILL.md#examples). If the target app doesn't call what it hooks, [add a method or function to the app](../../.agents/skills/target-apps/SKILL.md#add-a-test-situation) first.
