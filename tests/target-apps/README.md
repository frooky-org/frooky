# Target Apps

frooky uses target apps to test what only exists on the real operating system, e.g. its decoders, which read the classes of Android and iOS.

The agent tests (`value-passing-java` and `value-passing-debuggable`), the integration tests, and the examples in [`docs/examples/`](../../docs/examples/) use these Android apps. Those for iOS are [below](#ios):

| App                                                               | Package id                                   | What it does                                                                        |
| ----------------------------------------------------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------- |
| [`value-passing-java`](./android/value-passing-java/)             | `value_passing_java.frooky.target.app`       | Passes values of many Java and Android types to Kotlin methods that return them     |
| [`value-passing-debuggable`](./android/value-passing-debuggable/) | `value_passing_debuggable.frooky.target.app` | `value-passing-java` as a debuggable build, which ART treats differently            |
| [`value-passing-release`](./android/value-passing-release/)       | `value_passing_release.frooky.target.app`    | `value-passing-java` as a release build, minified with R8                           |
| [`value-passing-native`](./android/value-passing-native/)         | `value_passing_native.frooky.target.app`     | Passes values to native C functions through JNI, and runs code while libraries load |
| [`self-terminating`](./android/self-terminating/)                 | `self_terminating.frooky.target.app`         | Ends itself on every start, unless a script loaded with `-l` stops its two checks   |

Each app's `README.md` lists what its methods or functions are for.

> [!IMPORTANT]
> The package id of an app is `<app with - replaced by _>.frooky.target.app`, e.g. `value_passing_java.frooky.target.app` for `value-passing-java`.

## Building, Installing, and Deleting

From the repository root, build with [`scripts/target_apps.py`](../../docs/develop.md#helper-scripts) (cached by default; pass `-c` for a clean build) and install or delete with [`scripts/devices.py`](../../docs/develop.md#helper-scripts):

```bash
uv run scripts/target_apps.py build -p android                        # all Android apps without Gadget (cached)
uv run scripts/target_apps.py build -p android --gadget               # all Android apps with Frida Gadget
uv run scripts/target_apps.py build -p android value-passing-native   # one app
uv run scripts/target_apps.py build -p android -c                     # clean build

uv run scripts/devices.py install --platform android                  # install built APKs on attached Android devices
uv run scripts/devices.py install value-passing-native -d emulator-5554
uv run scripts/devices.py delete --platform android                   # uninstall target apps from attached Android devices
```

`devices.py install` compares the installed APK on each Android device with `android/dist/<app>.apk` and skips apps that are already up to date (pass `-f` to reinstall anyway). Use `-c` on `target_apps.py build` when you want a full clean rebuild instead of reusing `<app>/build/`.

Building needs a JDK and the Android SDK and NDK, e.g. from [Android Studio](https://developer.android.com/studio). Rooted/emulator tests also need a running frida-server on the device, which `uv run scripts/devices.py prepare` sets up.

## How an App Is Built

The apps are [MASTG demo apps](https://mas.owasp.org/MASTG/demos/) based on [`mas-app-android`](https://github.com/cpholguera/mas-app-android). An app's folder holds only what differs from the base app: `MastgTest.kt`, native sources in `cpp/`, `build.gradle.kts.*` snippets, an optional `AndroidManifest.xml`, and an optional `app.mk` with the `BUILD_TYPE`.

The build of an app:

1. **Clones the base app** into `<app>/build/`. The `Makefile` names the commit (`REPO_COMMIT`): if it changes, the clone is reset to it and the app is built from scratch. A build runs the code of the base app, so read what changed before you update the commit.
2. **Copies the app's files** into it, sets the package id, and with `--gadget` adds `libfrida-gadget.so`.
3. **Runs Gradle.**

`<app>/build/` and `dist/` are generated; don't edit them.

`target_apps.py` calls the Makefile in `tests/target-apps/android`, which you can also use directly (`GADGET=1` embeds Frida Gadget, `ANDROID_SERIAL` picks the device for `make install`):

```bash
cd tests/target-apps/android
make build TARGET_APP=value-passing-java       # writes dist/value-passing-java.apk
make uninstall TARGET_APP=value-passing-java
make install TARGET_APP=value-passing-java
```

`make build-all`, `make uninstall-all` and `make install-all` do the same for every app, and `make clean TARGET_APP=<app>` removes an app's build.

## The Log of an App

`mastgTest()` logs `mastgTest started` when it starts and `mastgTest finished` once it has made all its calls, on Android with the logcat tag `frooky-target`. The integration tests wait for these lines to know that the tap on "Start" arrived and that every hooked call has happened.

## iOS

`tests/target-apps/ios/` holds these apps, based on [`mas-app-ios`](https://github.com/cpholguera/mas-app-ios):

| App                                                              | App id                                    | What it does                                                          |
| ---------------------------------------------------------------- | ----------------------------------------- | --------------------------------------------------------------------- |
| [`value-passing`](./ios/value-passing/README.md)                 | `value_passing.frooky.target.app`         | Passes values to Objective-C, Swift and native functions              |
| [`value-passing-release`](./ios/value-passing-release/README.md) | `value_passing_release.frooky.target.app` | The same app as a stripped Release build                              |
| [`self-terminating`](./ios/self-terminating/README.md)           | `self_terminating.frooky.target.app`      | Ends itself when you press "Start", and with Gadget already at launch |

Building and installing runs on macOS with Xcode. Swift hooks need an arm64 process, i.e. a simulator on an Apple silicon Mac or a device:

```bash
# From the repository root on macOS (`python3` works directly if `.venv` isn't on the host):

# iOS Simulator without Gadget (used by CI and by the tests on a Mac):
uv run scripts/target_apps.py build -p ios

# iOS Simulator with Frida Gadget (listens on 127.0.0.1:27042 by default; no gum-graft or teamId needed):
uv run scripts/target_apps.py build -p ios --gadget

# iOS physical device without Gadget (e.g. jailbroken device with frida-server):
uv run scripts/target_apps.py build -p ios --sdk device

# Non-jailbroken physical iOS device with Frida Gadget + gum-graft (listens on 127.0.0.1:27042 over USB by default;
# signs with Keychain Apple Development teamId or --team-id; pass --gadget-address 0.0.0.0 only for Wi-Fi/LAN, see docs/develop.md#require-a-token-and-tls):
uv run scripts/target_apps.py build -p ios --sdk device --gadget --gum-graft

# Install or delete built iOS target apps on macOS:
uv run scripts/devices.py install --platform ios
uv run scripts/devices.py delete --platform ios
```

An app's `app.mk` sets its build configuration and `GADGET_ON_LOAD`, i.e. whether the Gadget holds the app at launch. Simulator apps are written to `ios/dist/<app>.app` and physical device apps to `ios/dist/device/<app>.app`. Downloaded Frida Gadget binaries are verified against GitHub's published SHA-256 digests and cached in `~/.cache/frooky/frida-gadget/`. The iOS agent and integration tests and `docs/examples/ios/` run against these apps; see [Test Setup](../../docs/develop.md#test-setup).
