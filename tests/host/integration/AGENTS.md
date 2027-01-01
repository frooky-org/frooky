# Integration test notes

Tests of the host, the agent and a real target app together, in `android/` and `ios/`. What belongs here, and what is an agent test instead, is in the Testing Guide of the root `AGENTS.md`. How to run them is in the `device-testing` skill.

## Fixtures

All in `conftest.py`. A test asks for one fixture that runs frooky, calls it with an inline hook file and the name of a target app (e.g. `"value-passing-java"`), and asserts on the events.

These return the path of `output.ndjson`:

- **`run_frooky(yaml, app)`,** the common case: starts the app, attaches frooky, taps "Start", waits until `mastgTest()` has finished and stops frooky.
- **`run_frooky_spawn(yaml, app, press_start=False)`:** lets frooky spawn the app (`-f`), for code that runs while the app starts. Skipped on iOS with Frida Gadget.

These return the output of frooky and its exit code:

- **`run_frooky_on_waiting_gadget(yaml, app)`** (iOS): starts an app whose Gadget waits on load, so that frooky installs its hooks before the app goes on.
- **`run_frooky_until_start_ends_app(yaml, app)`:** taps "Start" until the app ends, for apps that end themselves.
- **`run_frooky_until_app_ends(args, end_app)`:** waits for 100 events, calls `end_app()` and expects frooky to end by itself.
- **`run_frooky_until_ready(args)`:** runs frooky until it prints `Hooks ready`, for tests of the CLI.

Others:

- **`run_frooky_watch(yaml, app)`** runs `--watch` and returns a `WatchedFrooky`: `update_hook_file()` rewrites the hook file, with `is_valid=False` for one that frooky must reject, and `click_start_and_collect()` returns the events of one more run.
- **`find_matched_events(pattern)`:** the recorded calls of `output.ndjson` that contain `pattern`: a dict matches if its keys match, a list only with the same length.
- **`output_records()`:** every record, also `session-start`, `hook-file`, `hook` and `session-end`.
- **`check_example_configs(paths, app)`:** loads the built agent into the app and resolves these hook files, without running frooky.
- **`adb`, `start_android_app`, `ensure_android_app`** (Android): an `adb` call on the selected device, and an app that is started again or left running.

`run_frooky` and the fixtures like it also take `user_scripts` (for `-l`) and `frooky_args`. `platform` says which platform a test runs on: the test modules of `android/` set it, and `ios/conftest.py` skips the iOS tests where no iOS device is configured.

## Rules

- **Inline YAML:** a behavioral test writes its hook file in the test. Only `test_examples.py` reads `docs/examples/`.
- **Assertions compare against the literal values of the target app** (`MastgTest.kt`, the C sources, `MastgTest.swift`), so change both together (`target-apps` skill).
- **One run for several checks.** Each run costs 2 to 15 seconds, on every device and in CI: before you add one, add the hooks to a test that uses the same app and options. `run_frooky` also takes a list of hook files, and `hookFiles` of an event says which one recorded it. Only a CLI option, spawning or an app that ends needs a run of its own.
- **Wait for states, not for times.** The fixtures wait until the main activity has the focus, `mastgTest()` logged `mastgTest started` and `mastgTest finished` (log tag `frooky-target`), and frooky has exited after Ctrl+C, which writes every queued event. An iOS app with Gadget has no log to read, so there they wait until the app shows its result. Timeouts only detect a hang. Use `_wait_for()` in a new fixture, not `time.sleep()`.
- **A failed test** leaves frooky's log and the device's state in `test-failures/` in the repository root.
- **`-l` scripts of tests** are in `<platform>/scripts/`.
