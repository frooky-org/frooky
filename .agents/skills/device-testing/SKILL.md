---
name: device-testing
description: Use when running or debugging frooky tests that need an Android emulator or device, the iOS Simulator or an iPhone, meaning the agent tests (`npm run test:android`, `scripts/devices.py test-agent`) and the host integration tests (`tests/host/integration`), or when checking a change end to end with the real `frooky` CLI against an app. Also when frooky can't connect to a device, hooks don't fire, or agent changes have no effect.
---

# Testing against a device

Device runs are the slowest checks:

- [Bundle the hook files of an app into one run](#5-run-many-hook-files-at-once).
- Start the runs in the background on all devices at once, but never two runs on the same device, see [What Can Run at the Same Time](#6-what-can-run-at-the-same-time).
- Run `uv run scripts/format_and_lint.py` and `uv run pytest tests/host/unit` meanwhile.

**Run a finished change on all devices** (`-a`): the x86_64 and ARM64 Android emulators, the iOS Simulator and the iPhone, not only the local emulator. Phones are ARM64, and stack traces, thread suspension and hook code differ there. The user may be using a device, so say which devices a long run takes, and name each device that wasn't reachable.

## 1. Check the environment

In the devcontainer, adb and Appium run on the **host machine**. `.devcontainer/host-services.sh {status|start|stop|restart|check}` manages them there. It runs with `start` when the container starts, and warns if `adb`, `appium`, its drivers, `socat` (Linux) or `gum-graft` (macOS) are missing.

Appium 4 (`npm install -g "appium@4"`) needs these drivers, which `appium driver list --installed` shows:

- `appium driver install "uiautomator2@^10"` for Android
- `appium driver install "xcuitest@^13"` for iOS, on macOS

The container reaches the host through environment variables:

- `ADB_SERVER_SOCKET=tcp:host.docker.internal:5037`
- `APPIUM_URL=http://host.docker.internal:4723`
- `IOS_DISCOVERY_URL=http://host.docker.internal:4724` (started by `host-services.sh` on macOS hosts to expose `xcrun simctl` + `devicectl` discovery, Keychain `teamId`, and USB `usbmuxd` Gadget relays)

```bash
timeout 10 adb devices                                  # expect e.g. "emulator-5554  device"
uv run scripts/devices.py list                          # list Android & iOS targets
adb shell 'ps -A | grep -i frida'                       # frida-server must run (name may carry a version suffix)
frida-ps -U | head -3                                   # host frida can talk to it
frida --version; adb shell 'for f in /data/local/tmp/frida-server*; do $f --version; done'   # mismatch is the usual cause of connect errors
```

Remote devices come from the gitignored `frooky-devices.yaml` (`docs/develop.md#test-setup`):

- `devices.py list` shows each entry with its state, and `-d <name>` selects it. A serial such as `emulator-5554` always means the local device.
- The section `frida` has the token and the certificate for every `gadget` entry (`docs/develop.md#require-a-token-and-tls`). `other token or certificate in the app` means that the app has to be built and installed again.
- An `adb` entry needs Appium on port 4723 of its host, where the user runs `.devcontainer/host-services.sh restart --lan`.
- A `gadget` entry uses the WebDriverAgent on port 8100 of the device, without Appium. Only the user can start WebDriverAgent again if it stops. In `devices.py list`, `ready (app closed)` is normal, and `offline (no WebDriverAgent)` means that it has to be started.

If no device is listed, stop and tell the user. The emulator and host services have to be started on the host, and you can't do that from inside the container.

If frida-server isn't running, or `frida` reports `Need Gadget to attach on jailed Android`, prepare the devices (they must be rooted, as on emulator `google_apis` images):

```bash
uv run scripts/devices.py prepare -d <id>        # -a for all devices; a single one needs neither
```

For each device, `prepare`:

1. gets root (`adb root`, else `su`) and sets SELinux to permissive,
2. installs the newest frida-server with the host frida's major version to `/data/local/tmp/frida-server-<version>` (`--frida-version` to pick one). A server of another major version can't talk to the host, and an older server can crash the app on newer Android versions,
3. stops servers of other versions, starts this one and checks that frida reaches it.

It's safe to rerun. frida-server doesn't survive an emulator restart.

## 2. Agent tests (TypeScript)

```bash
uv run scripts/target_apps.py build -p android value-passing-java   # build host app once (cached)
uv run scripts/devices.py install value-passing-java                # install on attached Android devices
cd frooky/agent
npm run test:android -- -U                                          # -D <serial> with several devices
```

This spawns `value_passing_java.frooky.target.app` (`FRIDA_TEST_APP=<package>` overrides it) and runs every `*.test.ts` under `src/` except `src/ios/` inside it with `frida-test`. The app is only a clean host process that is the same on all devices and API levels: keep the Android and shared agent tests independent of its `MastgTest` methods.

**iOS:** on a Mac, `npm run test:ios:simulator`. From the devcontainer (`docs/develop.md#test-setup`):

1. Build and install the target app on macOS: `uv run scripts/target_apps.py build -p ios --gadget`, or `--sdk device --gadget --gum-graft` for an iPhone, then `uv run scripts/devices.py install`.
2. Run `uv run scripts/devices.py test-agent -d <ios-id>` (alias `test-unit`). It restarts the Gadget app via Appium and attaches over `-H <fridaHost> -n Gadget`.

**The device:**

- **frida-test takes it like frida:** `-U`, `-D <serial>` or `$FRIDA_DEVICE`. Without any of them it uses `$FRIDA_HOST`, else the local device, so pass `-U` or `-D`.
- **`uv run pytest tests/agent/unit` and `scripts/devices.py test-agent`** pick the device themselves and check that the target app is installed.
- **All devices in parallel:** `uv run scripts/devices.py test-agent -a` (`-j 1` for one after the other). The first device runs all tests. The others run those of their platform, `src/shared/gum`, `src/shared/native` and `FrookyAgent.test.ts`, as the other shared tests don't depend on the device. `--full` runs all tests on every device.

**Only some tests:** while iterating, run only the affected ones, and the whole suite once when the change is finished ("Testing Guide" in `AGENTS.md`). Pass paths to `frida-test:android`, which spawns the same app, or `-g <regex>` for the tests whose `describe()` and `it()` titles, joined by spaces, match it (case-insensitively; the others are reported as skipped):

```bash
npm run frida-test:android -- -U ./src/android/java/decoders
npm run frida-test:android -- -U -g "decoding a ByteBuffer" ./src/android
```

Set `FRIDA_TEST_REPORTER=failures` (or pass `--reporter failures`) when you only need the result: frida-test then prints the failed tests and the summary, not one line per test. `devices.py test-agent` on several devices at once and `pytest tests/agent/unit` set it themselves.

A failed comparison prints a diff of the expected and received values. For more:

- `-o <report>` writes a JSON report with each test's `location` (file and line), `output` (what it logged) and, for a failed comparison, `error.expected` and `error.actual`.
- `uv run pytest tests/agent/unit -k <pattern>` runs the matching tests through pytest, and shows the diff and the test's log.

## 3. Host integration tests (Python)

These need the **target apps** installed and **Appium** reachable. Each test launches an app via Appium, attaches `frooky -p <pid>` with an inline hook file, taps "Start", and asserts on `output.ndjson`. Tests of code that runs while the app starts use `run_frooky_spawn`, which lets frooky spawn the app (`-f`) and taps nothing. frooky gets `-D <serial>` when `ANDROID_SERIAL` is set, else `-U`.

```bash
uv run scripts/target_apps.py build -p android   # builds Android apps (cached; --gadget for Gadget, -c for clean build)
uv run scripts/devices.py install --platform android   # installs built APKs where missing or outdated (`delete` to uninstall)
uv run scripts/compile_agent.py --dev && uv sync   # the host must bundle the current agent
uv run scripts/devices.py test-integration -k <pattern>   # -d <id> | --platform android|ios | -a, --appium <ip>[:<port>]; other args go to pytest
```

- **One device:** the script chooses it like adb: `-s <serial>`, else `$ANDROID_SERIAL`, else the only attached one. It passes it to the tests as `ANDROID_SERIAL`, so frooky, frida, adb and Appium all use this device.
- **All devices (`-a`):** Android and iOS run in parallel, and a summary comes last. Pass `-j <N>` when several Android devices share one `adb` server so they run in parallel too (each one gets its own `APPIUM_SYSTEM_PORT`).
- **Plain `pytest tests/host/integration/android`** works too, with `ANDROID_SERIAL` set when several devices are attached.
- Appium is `$APPIUM_URL`, else `127.0.0.1:4723`; `--appium <ip>[:<port>]` overrides it. The script stops right away if Appium isn't reachable.
- `uv run scripts/target_apps.py build -p android <app>` and `uv run scripts/devices.py install <app> -d <id>` narrow building and installing to one app or device (`-c` on `target_apps.py build` forces a clean rebuild). `uv run scripts/devices.py delete [<app>] -d <id>` uninstalls them.
- Package ids are `<target-app with - replaced by _>.frooky.target.app`, e.g. `value_passing_java.frooky.target.app`.
- Test methods in the target app live in `tests/target-apps/android/<app>/MastgTest.kt` (or the C sources for `value-passing-native`). Assertions compare against the literal values in those files, so change both together.
- The fixtures (`run_frooky`, `run_frooky_spawn`, `find_matched_events`, ...) and the rules for a new test are in `tests/host/integration/AGENTS.md`. `output.ndjson` is NDJSON: each line is one record, an event (`type: call`) or one of the session records (`docs/output.md`).

## 4. Manual end-to-end check

```bash
uv run scripts/compile_agent.py --dev
uv run frooky -U -f <package> -e -vv hooks.yaml   # Android (-e prints events, -vv adds agent debug logs)

# iOS Gadget target (Simulator or physical device): start/recover the app via Appium first if stopped or crashed
uv run scripts/devices.py restart -d ios-simulator
uv run frooky -H host.docker.internal:27042 -n Gadget -e -vv hooks.yaml
```

## 5. Run many hook files at once

Never start frooky once per hook file. To check examples, take `# Expected` events from a real run or try several hook files, pass all files of an app to one run, and split its output by `hookFiles`. Most of a run is starting the app and installing the hooks: all 35 examples of an app take 5 seconds in one run, as long as a single one of them. What needs a run of its own is [below](#6-what-can-run-at-the-same-time).

This function spawns an Android target app, waits for the hooks, taps "Start", waits for the end of `mastgTest()` and stops frooky:

```bash
record() {  # record <device id> <package> <output folder> <hook file>...
  local id=$1 app=$2 out=$3; shift 3
  mkdir -p "$out"; rm -f "$out/events.ndjson"; adb -s "$id" logcat -c
  uv run frooky -D "$id" -f "$app" -o "$out/events.ndjson" "$@" > "$out/frooky.log" 2>&1 & local frooky=$!
  timeout 60 bash -c "until grep -q 'Hooks ready' '$out/frooky.log'; do sleep 0.3; done"
  local start; start=$(adb -s "$id" exec-out uiautomator dump /dev/tty | grep -oE 'text="Start"[^>]*bounds="[^"]*"' | grep -oE '[0-9]+,[0-9]+' | tr ',\n' '  ')
  adb -s "$id" shell input tap $(awk '{print ($1+$3)/2, ($2+$4)/2}' <<< "$start")
  timeout 60 adb -s "$id" logcat -m 1 -e 'mastgTest finished' -s frooky-target > /dev/null
  kill -INT "$frooky"; wait "$frooky"
}

# two apps on two emulators at the same time, each with all its hook files; $OUT is a folder outside of the repository
record emulator-5554 value_passing_java.frooky.target.app "$OUT/java" docs/examples/android/java/0[1-7]_*/*.yaml &
record emulator-5556 value_passing_native.frooky.target.app "$OUT/native" docs/examples/android/native/0[1-7]_*/*.yaml &
wait
```

`hookFiles` has the `id` of a hook file's `metadata`, or its path as given if it has none:

```bash
F=docs/examples/android/java/03_decoders/07_types.yaml
jq -c --arg f "$F" 'select(.type == "call" and (.hookFiles | index($f))) | {method, symbol, argsIn, argsOut, returnValue}' "$OUT/java/events.ndjson"   # events of one hook file
jq -r 'select(.type == "call") | .hookFiles[]' "$OUT/java/events.ndjson" | sort | uniq -c                                                            # events per hook file
jq -c 'select(.type == "session-end") | .hooks[] | select(.recorded == 0) | [.hookFile, .method // .symbol, .state, .filtered]' "$OUT/java/events.ndjson"   # hooks without an event
```

- A call that several hook files record in the same way is one event with all their names, so count by `hookFiles` and not by lines.
- A hook without events is often an overload or a wildcard match that the app doesn't call. Look at `state` and `filtered` before you look for a bug.
- If a bundle ends early or a hook file seems to disturb another one, run the two halves of the bundle at the same time on two devices, and go on with the half that fails.
- On iOS, pass several hook files to `run_frooky()` in a test (`tests/host/integration/AGENTS.md`), or to `frooky` as in [Manual end-to-end check](#4-manual-end-to-end-check).

## 6. What Can Run at the Same Time

**Only these need a run of their own**, everything else goes into one run per app:

- hook files with [`set`](../../../docs/set-values.md) and `-l` scripts, which change what the app does and so the events of the others
- examples that crash or end the app, and options that hold for the whole run (`-m`, `--runtime`, spawn or attach)
- a benchmark, and the one hook file that you suspect when a bundle fails: halve the bundle to find it

**Use every device in parallel, also on the same machine:** run unit and integration tests across all available emulators, simulators and devices at the same time. `scripts/devices.py test-agent`, `prepare`, `install` and `delete` already run across all selected devices in parallel; for `scripts/devices.py test-integration`, pass `-j <N>` when several Android devices share one `adb` server so they run in parallel too (each gets its own `APPIUM_SYSTEM_PORT`). Pipeline per device: as soon as one device finishes `test-agent` (or its platform's target apps are ready), start `test-integration` on it without waiting for slower devices or another platform's build.

**One after the other**, as they disturb each other:

- **Never several tests or frooky runs on the same device at the same time:** each restarts the app and kills the other's, so the results of both are wrong, and only one app is in the foreground. Bundle hook files into one run instead, or use another device; on a single device, run `test-agent` and `test-integration` one after the other while other devices run in parallel.
- **Only benchmarks and stability tests are serial per machine:** run at most one benchmark device per computer at a time, never on two emulators or simulators of one computer, and with nothing else running on that machine, or the numbers are wrong (`benchmarks` and `stability-tests` skills). Only separate machines or physical devices on separate hosts run benchmarks in parallel; unit and integration tests run in parallel on the same machine.

## Troubleshooting

- **`(N waiting)`** in the status bar (`Hooks ready: …` when output is piped): the class or module isn't loaded yet, the app hasn't run this code yet, or the name is wrong. Waiting hooks are installed when it loads, e.g. after pressing "Start". Check the name with `frida -U <app>` → `Java.use("...")`.
- **`(N not found)`:** the class or module was found, but the method or symbol wasn't.
- **Hooks not firing:** run `frooky -vv` for agent debug logs.
- `unable to connect to remote frida-server`, a version-mismatch error, or the app crashing with `Agent connection closed unexpectedly` right after spawn: run `uv run scripts/devices.py prepare` to install a current frida-server.
- Appium session errors in integration tests: the host relay can drop connections, and the tests retry a few times. Check that Appium is running on the host (`curl $APPIUM_URL/status`) and that the required driver (`uiautomator2` or `xcuitest`) is installed on the host (`appium driver list --installed`).
- **The first Appium session on iOS times out:** it builds WebDriverAgent, which can take longer than Appium waits. `WDA_DERIVED_DATA_PATH=<dir>` uses one that was built beforehand, as CI does.
- **Agent changes have no effect:** `frooky/agent/dist/agent-<platform>.js` is stale. Rebuild it.
- **Import errors or the wrong `frooky`:** `which frooky` must point into the venv, not a global install.
- **Hook file rejected:** the Python host validates hook files against `frooky/frooky-config.schema.json` in `frooky/runner/config.py` (see "Validate" in `skills/frooky/references/run.md`).
- **Cannot connect or cannot hook:** go through the commands of [Check the environment](#1-check-the-environment) in order: the device is listed as `device` (not `offline` or `unauthorized`), frida-server runs, the host frida can talk to it, and the versions fit. Then check the app:

  ```bash
  frida-ps -Uai | grep <package>               # installed ("-" in the PID column = not running)
  adb shell pidof <package>                    # running, only needed for attach (-n/-p), not spawn (-f)
  ```

  If frida-server doesn't run or can't be reached, run `uv run scripts/devices.py prepare`. Android test apps are built with `uv run scripts/target_apps.py build -p android` and installed with `uv run scripts/devices.py install`; their package ids are `<app with - replaced by _>.frooky.target.app`.
