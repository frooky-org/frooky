---
name: device-testing
description: Use when running or debugging frooky tests on an Android device or emulator, the iOS Simulator or an iPhone, meaning agent tests, integration tests, or the real `frooky` CLI against an app. Also when frooky can't connect to a device, hooks don't fire, or agent changes have no effect.
---

# Test on a device

Which tests a change needs is in the "Testing Guide" of `AGENTS.md`, and how devices, Gadget, tokens and `frooky-devices.yaml` are set up in [Test Setup](../../../docs/develop.md#test-setup).

- **Run a finished change on all devices** (`-a`), not only on the local emulator. The user may be using one: say which devices a long run takes, and name each one that wasn't reachable.
- **Start the runs in the background on all devices at once,** and run the static checks and the host unit tests meanwhile. What can't run at the same time is [below](#what-can-run-at-the-same-time).
- **[One run per app with all hook files](#run-many-hook-files-at-once),** as starting the app takes most of the time.

## Check the environment

In the devcontainer, adb and Appium run on the **host machine**, where `.devcontainer/host-services.sh {status|start|stop|restart|check}` manages them. The container reaches them through `ADB_SERVER_SOCKET`, `APPIUM_URL` and `IOS_DISCOVERY_URL`, all on `host.docker.internal`.

```bash
uv run scripts/devices.py list                          # Android and iOS
uv run scripts/devices.py prepare -d <id>               # -a for all; root, SELinux permissive, the right frida-server
adb shell 'ps -A | grep -i frida'; frida-ps -U | head -3   # frida-server runs, and frida reaches it
```

- **No device listed?** Stop and tell the user: emulators and host services can't be started from inside the container.
- **`ready` on Android** only means that adb reaches the device. frida-server doesn't survive a restart of the emulator: run `prepare` again, which is always safe. The device has to be rooted, as an emulator with a `google_apis` image is.
- **`prepare` takes the newest frida-server with the major version of the host's Frida** (`--frida-version` for another). One of another major version can't talk to the host, and an older one can crash the app on a new Android version.
- **States of an iOS app with Gadget:** `ready (app closed)` is normal. `offline (no WebDriverAgent)` means that the user has to start WebDriverAgent. `other token or certificate in the app`: build and install the app again.
- **A serial such as `emulator-5554`** always means the local device, a name that of `frooky-devices.yaml`.

## Agent tests

```bash
uv run scripts/target_apps.py build -p android value-passing-java && uv run scripts/devices.py install value-passing-java
uv run scripts/devices.py test-agent -a                 # the first device runs all tests, the others what depends on the device; --full: all
uv run scripts/devices.py test-agent -d <ios-id>        # restarts the app with Gadget; on a Mac also `npm run test:ios:simulator`
cd frooky/agent
npm run test:android -- -U                              # everything on one device
npm run frida-test:android -- -U ./src/android/java/decoders
npm run frida-test:android -- -U -g "decoding a ByteBuffer" ./src/android   # a regex for the titles of `describe()` and `it()`
```

- **The device is `-U`, `-D <serial>` or `$FRIDA_DEVICE`,** as for frida. Without one, frida-test uses `$FRIDA_HOST`, else the local computer.
- **`FRIDA_TEST_REPORTER=failures`** prints only the failed tests and the summary. `test-agent` on several devices sets it itself.
- **More about a failure:** `-o <report>` writes a JSON report with the location, the log, and the expected and actual value of each test. `uv run pytest tests/agent/unit -k <pattern>` shows them through pytest.
- **The app is only a clean process** (`FRIDA_TEST_APP=<package>` takes another one): Android and shared tests don't use its methods.

## Integration tests

They need the target apps, Appium and the current agent. Fixtures and rules are in `tests/host/integration/AGENTS.md`.

```bash
uv run scripts/target_apps.py build -p android && uv run scripts/devices.py install --platform android
uv run scripts/compile_agent.py --dev && uv sync
uv run scripts/devices.py test-integration -k <pattern>   # -d <id>, --platform or -a; other arguments go to pytest
```

- **The device** is `-d`, else `$ANDROID_SERIAL`, else the only one. The script passes it on, so that frooky, adb and Appium all use it. Plain `pytest tests/host/integration/android` needs `ANDROID_SERIAL` with several devices.
- **`-a` runs Android and iOS at the same time.** Several Android devices of one adb server also need `-j <N>`.
- **Appium** is `$APPIUM_URL`, else `127.0.0.1:4723`, or `--appium <ip>[:<port>]`.

## The real frooky

```bash
uv run scripts/compile_agent.py --dev
uv run frooky -U -f <package> -e -vv hooks.yaml           # -e prints the events, -vv the debug log of the agent
uv run scripts/devices.py restart -d ios-simulator        # starts an iOS app with Gadget, also after a crash
uv run frooky -H host.docker.internal:27042 -n Gadget -e -vv hooks.yaml
```

The package is `<app with - replaced by _>.frooky.target.app`, e.g. `value_passing_java.frooky.target.app`.

## Run many hook files at once

Never start frooky once per hook file: all 35 examples of an app take 5 seconds in one run, as long as a single one.

**For examples,** `uv run scripts/record_examples.py -d <id> -k <text>` does that, writes the events into `results/examples`, and checks the `# Expected` comments.

**For other hook files on Android,** this function spawns the app, waits for the hooks, taps "Start", waits for the end of `mastgTest()` and stops frooky:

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
```

On iOS, pass several files to `run_frooky()` in a test, or to `frooky`. Split the output by `hookFiles`, which has the `id` of the `metadata` of a hook file, or its path as given:

```bash
jq -c --arg f "$FILE" 'select(.type == "call" and (.hookFiles | index($f))) | {method, symbol, argsIn, argsOut, returnValue}' events.ndjson
jq -c 'select(.type == "session-end") | .hooks[] | select(.recorded == 0) | [.hookFile, .method // .symbol, .state, .filtered]' events.ndjson   # hooks without an event
```

- **Count by `hookFiles`, not by lines:** a call that several files record in the same way is one event with all their names.
- **A hook without events** is often an overload that the app doesn't call: look at `state` and `filtered` before you search for a bug.
- **If a run ends early or one file disturbs another,** run the two halves on two devices, and go on with the half that fails.

## What Can Run at the Same Time

**These need a run of their own,** everything else goes into one run per app:

- hook files with `set` and `-l` scripts, which change what the app does and so the events of the others
- examples that crash or end the app, and options for the whole run (`-m`, `--runtime`, spawn or attach)
- the one hook file that you suspect

**Several devices run at the same time,** also on one computer: unit, integration and stability tests have to pass on a busy one. Go on per device: start `test-integration` on one as soon as its `test-agent` is done, without waiting for slower ones.

**Never two tests or frooky runs on one device:** each restarts the app and ends the other's, so both results are wrong.

**Only a benchmark needs its computer for itself** (`benchmarks` skill).

## Troubleshooting

- **`(N waiting)`:** the class or module isn't loaded yet, or the name is wrong. Check it with `frida -U <app>` and `Java.use("...")`. **`(N not found)`:** the class or module is there, but not the method or symbol.
- **Can't connect, `Need Gadget to attach on jailed Android`, a version error, or `Agent connection closed unexpectedly` right after the start:** go through [Check the environment](#check-the-environment), and run `devices.py prepare`.
- **Is the app there?** `frida-ps -Uai | grep <package>` (`-` as PID: not running).
- **Agent changes have no effect:** `frooky/agent/dist/` is stale, build it again.
- **Import errors or the wrong `frooky`:** `which frooky` has to point into `.venv`.
- **Appium errors:** the connection to the host can drop, and the tests retry a few times. Check `curl $APPIUM_URL/status`, and on the host `appium driver list --installed` for `uiautomator2` or `xcuitest`.
- **The first Appium session on iOS times out:** it builds WebDriverAgent. `WDA_DERIVED_DATA_PATH=<dir>` uses one that was built before, as CI does.
