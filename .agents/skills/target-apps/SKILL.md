---
name: target-apps
description: Use when changing, adding, building or installing a frooky target app (tests/target-apps/), e.g. adding a method or C function that a test or an example in docs/examples/ needs.
---

# Target apps

The tests and the examples only run against frooky's own apps. Read [tests/target-apps/README.md](../../../tests/target-apps/README.md) first: it has the apps, what the folder of an Android app holds, and the commands that build and install them. The folder of each iOS app has a README of its own. Use only these commands, never Gradle or `adb`.

## Add a test situation

A situation that a test needs, e.g. a call from a library constructor, a deep call chain or a class loader, belongs in a target app:

1. Add the method or function, with a comment on what it's for, and list it in the app's `README.md`.
2. Add or extend the example with its `# Expected` events (`write-docs` skill, "Examples").
3. Test the behavior with an agent test, or an integration test if it needs a real app run ("Testing Guide" in `AGENTS.md`).

Assert on the app's own values and frames, e.g. `JNI_OnLoad+0x... (libloadTime.so:...)` or `org.owasp.mastestapp.MastgTest...`. Frames of the linker, ART or the framework differ between Android versions.

## After a change

- **Native app:** update the offsets (`update-native-offsets` skill), and run its integration tests.
- **Any app:** install it on all devices, and run all its examples in one run (`device-testing` skill, "Run many hook files at once").
