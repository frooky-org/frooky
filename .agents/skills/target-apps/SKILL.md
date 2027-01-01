---
name: target-apps
description: Use when changing, adding, building or installing a frooky target app (tests/target-apps/), e.g. adding a method or C function that a test or an example in docs/examples/ needs.
---

# Target apps

The integration tests and the examples in `docs/examples/` run against frooky's own apps in `tests/target-apps/android/<app>/` (`value-passing-java`, `value-passing-debuggable`, which is the same app as a debuggable build, `value-passing-release`, the same app minified with R8, `value-passing-native`, `self-terminating`) and `tests/target-apps/ios/<app>/` (`value-passing`, `value-passing-release`, `self-terminating`). Test frooky against these, not against system libraries or third-party apps: a situation a test needs (e.g. a call from a library constructor, a deep call chain, a class loader) belongs in a target app. [tests/target-apps/README.md](../../../tests/target-apps/README.md) describes the apps, how they are built, and the iOS builds.

## Sources

- **Android:** `MastgTest.kt`, `cpp/*.c` with `cpp/CMakeLists.txt`, `build.gradle.kts.*`, an optional `AndroidManifest.xml` that replaces the base app's, and an optional `app.mk` that sets `BUILD_TYPE`.
- **iOS:** `MastgTest.swift`, which `value-passing-release` shares with `value-passing`, and `MastgSDK/` for the embedded framework.
- **The app's `README.md`** lists what each function or method is for.
- **Never edit** `<app>/build/`, a generated clone of the base app, or `dist/` with the built apps. Both are gitignored.

## Build and install

Use only these two scripts (or the Makefile they call), never Gradle or `adb` directly:

```bash
uv run scripts/target_apps.py build -p android [<app>...]   # reuses cached builds; -c for a clean one, --gadget embeds Frida Gadget
uv run scripts/devices.py install [<app>...] [-d <id>]      # installs the apps that are missing or differ from the build
uv run scripts/devices.py delete [<app>...] [-d <id>]       # uninstalls them
```

With the Makefile, `make install` only installs the last built APK. Build first, and uninstall the old app so that nothing of the old build remains (`ANDROID_SERIAL` picks the device):

```bash
cd tests/target-apps/android
make build TARGET_APP=<app>        # copies the sources into <app>/build/, runs Gradle, writes dist/<app>.apk
make uninstall TARGET_APP=<app>
make install TARGET_APP=<app>
# all apps: make build-all, make uninstall-all, make install-all; remove a build: make clean TARGET_APP=<app>
```

## Add a test situation

1. Add the method or function to the target app, with a comment on what it's for, and list it in the app's `README.md`.
2. Add or extend the example in `docs/examples/` with its `# Expected` events (`write-docs` skill, "Examples").
3. Test the behavior with an agent test, or in `tests/host/integration/<platform>/` if it needs a real app run ("Testing Guide" in the root `AGENTS.md`).

Assert on the app's own values and frames, e.g. `JNI_OnLoad+0x... (libloadTime.so:...)` or `org.owasp.mastestapp.MastgTest...`. Frames of the linker, ART or the Android framework differ between Android versions.

## After a change

- **After changing a native app**, check its functions' offsets with the `update-native-offsets` skill and run the integration tests of that app.
- **After changing any app**, run all its examples in one run (`device-testing` skill, "Run many hook files at once"), and install it on all devices with one `devices.py install`, which works on them in parallel.
