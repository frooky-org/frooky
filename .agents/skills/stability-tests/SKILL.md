---
name: stability-tests
description: Use when checking that frooky stays stable for a long time or under load (scripts/stability.py), meaning long sessions, memory, `--watch`, and hooks that come and go. Also when changing these scripts, or after a change to how hooks are installed or removed, a cache, the event queue or `--watch`.
---

# Stability tests

They answer whether something gets worse the longer frooky runs, or breaks when hooks come and go. What each command checks, its options and when to run it: [Stability Tests](../../../docs/develop.md#stability-tests). How fast frooky is: `benchmarks` skill.

## Before a run

- **Ask first,** and say which devices it takes and for how long. A device can do nothing else meanwhile, but its computer can: frooky has to be stable on a busy one too.
- **Take a device of each platform.** For a change to Java hooks only, Android is enough.
- **Build the agent** (`uv run scripts/compile_agent.py --prod`) and install the target apps. `load` compiles its own script, the others run the real frooky.

## Run them

In the background, on all devices at the same time. A command only waits while another one runs on its device, or a benchmark on its computer.

```bash
uv run scripts/stability.py all -a                        # about 30 minutes, 15 on iOS
uv run scripts/stability.py session -d <id>               # 5 minutes per app; -m 10 before a release
uv run scripts/stability.py watch -d <id>                 # 3 minutes per kind of hook
uv run scripts/stability.py load -d <id>                  # about 8 minutes, 3 on iOS
uv run scripts/stability.py load -d <id> --without-cmodule -k "hooks reloaded"   # iOS: hooks as without a jailbreak
uv run scripts/stability.py start -d <id>                 # Android with frida-server
```

## Read the result

- **Memory that rises in the first rounds and then stays** is a cache that fills. A failure is what still grows after that.
- **Run a failure again before you search:** two runs on one device look like a leak or a crash. If it only comes on a busy computer, it is a failure too.
- **Find the cause by halving:** give `frooky` one folder of examples, or `load` one case with `-k` and a longer `--duration-ms`. A reload that keeps 1 KB is invisible after 10 reloads.
- **Then ask who keeps it.** In frooky, look at what is stored per call, thread, hook, class loader or library: does `unregisterHooks()` remove it, does a call that still runs when its hook is removed leave something, and has each cache a limit?
- **If a plain Frida script does the same,** it isn't frooky's: add it to the list below, without a workaround.
- **A case that hangs although the app goes on** has lost its connection, as its threads take all cores of an emulator on another computer. Give them a pause, as `busyCase()` does.

## Known

None of these hurts a normal session.

- **Exceptions** (left out by `session`): about 3.5 KB stay for each one that leaves a hooked function, until its thread ends.
- **Native stack traces on an x86_64 emulator:** about 1.2 files stay open for each new thread that records one, so after about 27,000 threads the app can't open files any more. A plain Frida script does the same with `Backtracer.ACCURATE`. ARM64 uses `FUZZY` and has no such problem. `load` therefore creates at most 2,000 threads per round.
- **`load --runtime v8`:** 13 of 22 cases fail on ARM64. The memory of the script grows, e.g. by 3.5 KB for each recorded Java call, and a thread with a stack of 48 KB records nothing. Whether V8 frees the memory later isn't known: compare with the last release.
- **`load`, "frooky stops":** the memory of the agent stays (17 to 55 MB) if threads are inside a hook at that moment.
- **`load` with a `--duration-ms` of a minute or more:** the memory of the agent grows by up to 0.3 MB per second while several threads run JavaScript without a break, also in a plain Frida script. A Java case that runs alone (`-k`) is close to the limit at the normal length too, as the memory of a new app is still small.
- **`session` on an iPhone without a jailbreak:** the memory of the agent rises by more than 100 MB and is freed again, so the lowest values are compared. The cause isn't known.
- **`watch` on iOS:** about 30 KB stay for each change that adds or removes a Swift hook together with a hook on a known C function without `params`, e.g. `CC_SHA256`. Each of them alone keeps nothing, and neither do the same calls without the host. The cause isn't known.
- **`watch` with short Java methods:** a hook records nothing if Android has compiled the method into its caller. Those in `VERSIONS` are long enough.
- **One script loaded right after another, on ARM64:** a thread can crash in Frida if Android suspends it while Frida still frees the first script, in about 1 of 150 unloads while all threads run Java code. `load` waits 0.3 s in between.

## Change them

- `scripts/stability_lib/`: one module per command, `_app_run.py` (runs frooky on an app), `_memory.py` (what counts as growth).
- `frooky/agent/scripts/stability/`: the scripts that call the test function of the app and measure its memory. The cases of `load` are in `frooky/agent/scripts/benchmarks/stressCases.ts`, as they share the script of the benchmarks.
- **A limit is the noise plus some room,** measured with a run that has no leak. Don't raise one to make a run pass.
- **An example that keeps memory for a good reason** goes to `LEFT_OUT` in `session.py`, with the reason.
