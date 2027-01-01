---
name: stability-tests
description: Use when checking that frooky stays stable for a long time, meaning long sessions, memory of the agent, the app and the host, live changes of hook files with --watch, and hooks that are installed, called and removed under load (scripts/stability.py). Also when changing these scripts, or after a change to how hooks are installed or removed, to a cache, to the event queue or to --watch.
---

# Stability tests

They answer whether something gets worse the longer frooky runs, or breaks when hooks come and go. How fast frooky is, is the task of the `benchmarks` skill. What each command checks and its options are in `docs/develop.md#stability-tests`.

## Before a run

- **Ask first,** and say which devices it takes and for how long. A device can do nothing else meanwhile.
- **Take a device of each platform:** Java and native hooks run on Android, Objective-C, Swift and native hooks on iOS. For a change to Java hooks only, Android is enough.
- **Build the agent** (`uv run scripts/compile_agent.py --prod`) and install the target apps. `session`, `watch` and `start` run the real frooky, `load` compiles its own script.

## Run them

One command after the other on a device, in the background, with several devices at once if they are on different computers:

```bash
uv run scripts/stability.py session -d <id>               # 5 minutes per app; -m 10 before a release
uv run scripts/stability.py watch -d <id>                 # 3 minutes per kind of hook
uv run scripts/stability.py load -d <id>                  # about 5 minutes
uv run scripts/stability.py load -d <id> --without-cmodule -k "hooks reloaded"   # iOS: hooks as without a jailbreak
uv run scripts/stability.py start -d <id>                 # Android with frida-server
```

## Read the result

- **Memory that rises in the first rounds and then stays** is a cache that fills. A failure is what still grows after that.
- **Find the cause by halving:** give `frooky` only one folder of examples, or `load` one case with `-k` and a longer `--duration-ms`. A reload that keeps 1 KB is invisible after 10 reloads.
- **Then ask who keeps it.** In frooky, look at what is stored per call, thread, hook, class loader or library: does `unregisterHooks()` remove it, does a call that is still running when its hook is removed leave something, and does each cache have a limit? A `Map` whose keys come from the app needs one.
- **If a plain Frida script does the same,** it isn't frooky's. Add it to the list below, and don't write a workaround for it: a few KB per event of a rare kind don't hurt a session.
- **Two runs that disturbed each other** look like a leak or a crash. Run a failure again alone before you search.

## Known

None of these hurts a normal session. Why the memory rises on an iPhone, and why 30 KB stay per change, isn't known.

| What happens                                                                                                                                                                                                                                                                                                       | Where it shows                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| About 3.5 KB stay for each exception that leaves a hooked function, until its thread ends                                                                                                                                                                                                                          | The exception examples, which `session` leaves out                |
| The memory of the agent stays (17 to 55 MB) if threads are inside a hook when frooky stops. Otherwise all of it is freed                                                                                                                                                                                           | `load`, "frooky stops"                                            |
| The memory of the agent rises by more than 100 MB and is freed again on an iPhone without a jailbreak, so the lowest values are compared                                                                                                                                                                           | `session`                                                         |
| About 30 KB stay for each change of a hook file on iOS, if it adds or removes a Swift hook and a hook on a C function that frooky knows, e.g. `CC_SHA256`, without `params` in the hook file. Each of them alone keeps nothing, and neither do the same calls of the agent without the host. The cause isn't known | `watch`                                                           |
| The memory of the agent grows by up to 0.3 MB per second while several threads run JavaScript without a break, so a case of `load` fails with a `--duration-ms` of a minute or more. A plain Frida script does the same, also without a hook                                                                       | `load` with a longer `--duration-ms`                              |
| A hook on a short Java method records nothing, as Android has compiled the method into its caller                                                                                                                                                                                                                  | A `watch` run with other methods than the long ones in `VERSIONS` |

## Change them

- `scripts/stability.py` and one module per command in `scripts/stability_lib/`. `_app_run.py` runs frooky on an app, with the helpers of the integration tests, and `_memory.py` decides what counts as growth.
- `frooky/agent/scripts/stability/`: the scripts that call the test function of the target app and measure its memory. The cases of `load` are in `frooky/agent/scripts/benchmarks/stressCases.ts`, as they share the script of the benchmarks.
- **A limit is the noise plus some room,** measured with a run that has no leak. Don't raise one to make a run pass.
- An example that keeps memory for a good reason goes to `LEFT_OUT` in `session.py`, with the reason.
