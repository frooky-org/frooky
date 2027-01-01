# Scripts notes

Development scripts, run from the repository root with `uv run scripts/<name>.py`. What each one does for a developer is in [docs/develop.md](../docs/develop.md#helper-scripts), and `--help` shows its options. The files of this folder are the commands. The modules they import are in the five `*_lib/` folders, one per area.

## Where to change what

- **`devices.py`:** one `cmd_*` function per subcommand, with the modules in `device_lib/`:
  - `_device.py` (`Device`, ids of the target apps), `_devices.py` (finds the devices), `_device_config.py` (`frooky-devices.yaml`, also its section `frida`), `_device_selection.py` (the options `-d`, `-a` and for Appium)
  - `_device_apps.py` (`install`, `delete`), `_device_tests.py` (`test-agent` with the paths of its tests, `test-integration`), `_prepare_android.py` (one process per adb server)
  - `_appium.py` (sessions, restarts an app), `_wda_bridge.py` (answers Appium calls with a WebDriverAgent), `_frida_gadget.py` (waits for the port), `_ios_host_discovery.py` (also runs as a script on the Mac host)
- **`target_apps.py`** runs the Makefiles in `tests/target-apps/`, and **`compile_agent.py`** builds the agent.
- **`format_and_lint.py`:** add a check to `CHECKS`.
- **`generate_android_sdk_tables.py`, `generate_ios_sdk_tables.py`:** the lists are in `native_functions/*.yaml`, the modules in `sdk_tables_lib/`. `_specifications.py` has the part of the lists that a platform uses and its hash, also for `format_and_lint.py`.
- **`benchmark.py`, `stability.py`:** add a command to `COMMANDS`, and a module for it to `benchmark_lib/` or `stability_lib/`. What the other modules do is in the skills `benchmarks` and `stability-tests`. `_page_devices.py` says which devices `tables --measure` takes.
- **`record_examples.py`, `benchmark.py compare`:** in `release_lib/`, `_baseline.py` (a clone of an earlier version, for both), `_example_runs.py` (which examples share a run, and which a device can't record), `_record_device.py` (one process per device, with the helpers of `tests/host/integration/conftest.py`), `_expected_events.py` (checks a `# Expected` comment), `_event_changes.py` (what changed, and what differs in every run)

## Rules

- **Only the standard library** in `format_and_lint.py`, `sdk_tables_lib/_specifications.py`, `target_apps.py`, `compile_agent.py` and `device_lib/_ios_host_discovery.py`: CI and the Mac host run them without `.venv`.
- **Imports name the folder:** `from device_lib._device import Device`. A module can't be run as a file, except `_ios_host_discovery.py`, which imports no other module.
- **Tests** are in `tests/host/unit/scripts/test_<name>.py`.
- **A new script** gets a first docstring line that says what it does, a row in the table of `docs/develop.md`, and a line under "Commands" in the root `AGENTS.md` if it is used often.
- **`benchmark.py compare` runs the scripts of an earlier version.** It replaces `compile_benchmark()` in `_benchmark.py` and uses `-d`, `-k`, `-o` and `--rounds`, so keep these names, and those of the cases.
- **If `record_examples.py` reports a comment that is right,** first look whether the comment can be clearer. Otherwise extend the exceptions in `_expected_events.py`.
- **Addresses of devices** stay in the gitignored `frooky-devices.yaml`, never in a script or a test.
- **A token and TLS are only for Frida Gadget in a target app that we build for the network** (`--gadget-address` isn't `127.0.0.1`). Never set them up for `frida-server`, also not in `prepare`, or for a local Gadget: other Frida tools and apps must still be able to use the device, and over adb (`-U`, `-D`) Frida can't pass a token.
- **Connect to a Gadget with `add_gadget_device()`** (`_frida_gadget.py`), which passes the token and the certificate. A subprocess gets them from `FridaCredentials.env()`. Never pass the token as an argument, or print it.

## Generated SDK Tables

Never edit a table by hand: change a list or the script, then run the generators. CI generates none of them, so whoever changes a list, a script, the NDK or Xcode runs them. The result belongs to the same commit.

```bash
uv run scripts/generate_android_sdk_tables.py   # any OS with the Android NDK
uv run scripts/generate_ios_sdk_tables.py       # a Mac with the newest Xcode (`update-swift-abi` skill)
```

They write `<table>.generated.ts` in `frooky/agent/src/<platform>/native/decoders/framework/`, and `frozenSwiftTypes` in `src/ios/swift/`:

- **`androidKnownFunctions`, `iosKnownFunctions`:** the C functions that native hooks decode without `params` and `returns`, from `platform.yaml` (public API of the NDK and the iOS SDK) and `third_party.yaml` (libraries of the platforms: BoringSSL, SQLite).
- **`androidSystemConstants`, `iosSystemConstants`:** the constants of system calls (`{ bitmask: openFlags }`, ...) and the names of `errno`, per architecture, from `system_constants.yaml`.
- **`androidKnownStructs`, `iosKnownStructs`:** the structs of the C library that need no definition in `types`, with the type and offset of each field per architecture, from `structs.yaml`.
- **`frozenSwiftTypes`, `importedCTypes`** (iOS): the `@frozen` Swift types, and the C enums, option sets and typed constants of the SDK.
- **`frooky/ios-enums.json`:** the names and values of these enums. The host replaces `enum` in a hook file by them, so the agent needs no table. `enums.yaml` lists the constants that it leaves out, as their names would be wrong, and a unit test compares the two.

Rules:

- **Only add public, stable C functions and structs,** and never write a value, an offset or a size by hand.
- **The six tables of the lists have a hash in their header,** of the part of the lists that the platform uses: a function of Android only leaves the iOS tables valid, so it needs no Mac.
- **The `sdk-tables` check** of `format_and_lint.py` fails for a table generated from an older list. It needs no SDK, so it doesn't notice a new NDK or Xcode: run the generators then too.
