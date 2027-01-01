# frooky on Android

frooky reaches an Android app through `frida-server` on a rooted device or emulator, or through Frida Gadget in the app. This page explains both setups and what differs between them.

<!-- TOC -->

- [Which Setup Do I Need?](#which-setup-do-i-need)
- [Rooted Device or Emulator](#rooted-device-or-emulator)
- [Tested Versions of ART](#tested-versions-of-art)
- [Frida Gadget in the App](#frida-gadget-in-the-app)
- [Requirements](#requirements)

<!-- /TOC -->

## Which Setup Do I Need?

| You have                        | Use                                                 | Connect with                        |
| ------------------------------- | --------------------------------------------------- | ----------------------------------- |
| A rooted device, or an emulator | [`frida-server`](#rooted-device-or-emulator)        | `frooky -U -f <package> hooks.yaml` |
| A device without root           | [Frida Gadget in the app](#frida-gadget-in-the-app) | `frooky -U -n Gadget hooks.yaml`    |

Hook files are the same in both setups.

## Rooted Device or Emulator

`frida-server` runs on the device as root, see [Frida's Android documentation](https://frida.re/docs/android/). For an emulator, choose a system image without the Play Store, as the others don't allow root. With `frida-server`, frooky works with any installed app:

```bash
frooky -U -f com.example.app hooks.yaml        # start the app, and record its startup
frooky -U -N com.example.app hooks.yaml        # attach to the running app
```

`-f` starts the app suspended and installs the hooks before its code runs, see [Hook Installation Timing](./hook-installation-timing.md). With several devices, choose one with `-D <serial>`, e.g. `-D emulator-5554`. If frooky reports `need Gadget to attach on jailed Android`, `frida-server` isn't running, e.g. after a restart of the device.

frooky is tested this way, on the emulators of [Supported Platforms](../README.md#supported-platforms).

## Tested Versions of ART

Java hooks depend on ART, the Java runtime of Android. Two devices with the same version of Android can have different builds of it, as Google updates ART through Google Play, and a vendor can change it. frooky is tested with these, on Google's emulator images:

| Android       | ART         | Security patch | Memory pages | Architectures     |
| ------------- | ----------- | -------------- | ------------ | ----------------- |
| 15 (API 35)   | `350820300` | 2024-09-05     | 4 KB         | `arm64`, `x86_64` |
| 16 (API 36.0) | `360527520` | 2025-07-05     | 4 KB         | `arm64`, `x86_64` |
| 16 (API 36.1) | `361153460` | 2026-01-05     | 4 KB         | `arm64`, `x86_64` |
| 16 (API 36.1) | `361099999` | 2026-01-05     | 16 KB        | `x86_64`          |

**Other builds and Android phones, e.g. of Google, Samsung or Xiaomi, aren't tested.** They should work, as frooky finds most of what it needs while the app runs. It [warns](./app-stability.md#if-the-app-is-slow-freezes-or-crashes) if it notices a build of ART that it doesn't know. This shows the version on a device:

```bash
adb shell dumpsys package com.google.android.art | grep versionCode
```

Native hooks don't depend on ART, except for Java stack traces and values such as `jstring`.

## Frida Gadget in the App

Without root, `frida-server` can't run, and frooky reports `need Gadget to attach on jailed Android`. The app must load Frida Gadget itself:

1. Add `libfrida-gadget.so` of each ABI (`arm64-v8a`, `x86_64`) to the APK, see [Frida's Gadget documentation](https://frida.re/docs/gadget/). An optional config file goes next to it, as `libfrida-gadget.config.so`. Gadget only finds this file if Android extracts the app's libraries, i.e. with `android:extractNativeLibs="true"` in the manifest.
2. Load it before the code you want to record, e.g. with `System.loadLibrary("frida-gadget")`.
3. Sign and install the APK. Without a config file, the app waits with a blank screen until frooky connects, see below.

Start the app on the device, then attach:

```bash
frooky -U -n Gadget hooks.yaml
```

Frida reaches the Gadget through adb, so `-U` and `-D <serial>` work as with `frida-server`. The differences:

- **The startup isn't recorded:** with `"on_load": "resume"` in Gadget's config file (`libfrida-gadget.config.so`), the app starts without waiting, and frooky attaches afterwards. Hooks of classes and libraries that load later are still installed when they load.
- **An app that waits:** with `"on_load": "wait"`, or without the config file, Gadget holds the app until frooky connects with `-f re.frida.Gadget`, as in [Apps That Wait for frooky](./ios.md#apps-that-wait-for-frooky). frooky then records the startup too. Connect within 15 seconds, as Android ends an app that takes longer to start.
- **Repackaging changes the signature:** an app that checks its signature, or features that depend on it, can fail.

The Gadget build of frooky's target app (`scripts/target_apps.py build -p android --gadget`) loads Gadget from a `ContentProvider`, before the app's own code. With it, both ways were checked on an Android 16 emulator without `frida-server`: attaching with `-n Gadget`, and recording `MainActivity.onCreate` with `-f re.frida.Gadget` and `"on_load": "wait"`. The integration tests don't cover this setup.

## Requirements

- **64-bit apps:** frooky hooks ARM64 and x86_64 processes, and stops with an error in a 32-bit one. An app that only has 32-bit native libraries runs in such a process.
- **Frida versions:** `frida-server` or Frida Gadget should have the version of the Frida that frooky uses. frooky needs Frida 17, from 17.32.3 on. `frooky --version` shows it. Once frooky is connected, its header shows this version as `Frida host`, and the one on the device as `Frida device`.
