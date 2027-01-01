---
name: target-apps
description: Use when changing, adding, building or installing a frooky target app (tests/target-apps/), e.g. adding a method or C function that a test or an example in docs/examples/ needs.
---

# Target apps

The tests and the examples only run against frooky's own apps. [tests/target-apps/README.md](../../../tests/target-apps/README.md) describes them, their builds, also those for iOS, and the Makefile.

## Sources

In `tests/target-apps/<platform>/<app>/`:

- **Android:** `MastgTest.kt`, `cpp/*.c` with `cpp/CMakeLists.txt`, `build.gradle.kts.*`, and optionally an `AndroidManifest.xml`, which replaces the one of the base app, and `app.mk` with the `BUILD_TYPE`.
- **iOS:** `MastgTest.swift`, which `value-passing-release` shares with `value-passing`, and `MastgSDK/` for the embedded framework.
- **`README.md`** lists what each function or method is for.
- **Never edit** `<app>/build/` or `dist/`: both are generated.

## Build and install

Only with these two scripts, never with Gradle or `adb`:

```bash
uv run scripts/target_apps.py build -p android [<app>...]   # cached; -c for a clean build, --gadget embeds Frida Gadget
uv run scripts/devices.py install [<app>...] [-d <id>]      # the apps that are missing or differ from the build, on all devices at once
uv run scripts/devices.py delete [<app>...] [-d <id>]
```

## Add a test situation

A situation that a test needs, e.g. a call from a library constructor, a deep call chain or a class loader, belongs in a target app:

1. Add the method or function, with a comment on what it's for, and list it in the app's `README.md`.
2. Add or extend the example with its `# Expected` events (`write-docs` skill, "Examples").
3. Test the behavior with an agent test, or an integration test if it needs a real app run ("Testing Guide" in `AGENTS.md`).

Assert on the app's own values and frames, e.g. `JNI_OnLoad+0x... (libloadTime.so:...)` or `org.owasp.mastestapp.MastgTest...`. Frames of the linker, ART or the framework differ between Android versions.

## After a change

- **Native app:** update the offsets (`update-native-offsets` skill), and run its integration tests.
- **Any app:** install it on all devices, and run all its examples in one run (`device-testing` skill, "Run many hook files at once").
