# AGENTS.md

frooky is a Frida-based dynamic analysis tool for Android and iOS apps. Users describe hooks in YAML hook files; frooky injects a TypeScript Frida agent into the target app and writes captured events as NDJSON. Its use cases, goals and non-goals are in [docs/design-goals.md](docs/design-goals.md): check new features against them.

Two components, each with its own build and tests:

- **Host** (`frooky/`, Python): CLI, device attach/spawn, loads and validates hook files, writes `output.ndjson`.
- **Agent** (`frooky/agent/`, TypeScript): runs inside the target process, normalizes hook declarations, installs hooks, decodes values. See [frooky/agent/AGENTS.md](frooky/agent/AGENTS.md).

Read the notes of a folder before you change it: [scripts/AGENTS.md](scripts/AGENTS.md) says which script and module does what, and [tests/host/integration/AGENTS.md](tests/host/integration/AGENTS.md) lists the fixtures of the integration tests.

## Target Platforms

Target platforms to support (keep cross-platform compatibility in mind so fixes on Linux x86_64 do not break macOS Apple Silicon / M1 environments and vice versa):

- Android devices (ARM64)
- Android Emulator (macOS ARM64, x86_64 on Debian)
- iOS devices (ARM64)
- iOS Simulator (ARM64)

## Commands

```bash
uv run scripts/compile_agent.py --dev   # build agents -> frooky/agent/dist/agent-android.js and agent-ios.js (runs npm ci)
uv sync                                 # sync dependencies and install host in editable mode (.venv)
uv run scripts/format_and_lint.py       # formatting, lint and types of Python, TypeScript and the docs at the same time, one line per check (-l lists them; `format_and_lint.py ruff pyright` runs only these)
uv run pytest tests/host/unit           # the host unit tests, no device needed (-k <pattern> for some)
uv run pytest tests/agent/unit          # agent tests through pytest, same tests as `npm run test:android` (docs/develop.md)
uv run ruff check --fix . && uv run ruff format .   # fix Python lint and formatting (config in pyproject.toml)
uv run scripts/target_apps.py build -p android   # build Android target apps (cached; --gadget for Gadget, -c clean)
uv run scripts/target_apps.py build -p ios       # Mac: build iOS apps (--sdk simulator|device, --gadget, --gum-graft)
uv run scripts/devices.py list          # Android devices/emulators and iOS Simulators/devices
uv run scripts/devices.py prepare       # root, SELinux permissive, install and start frida-server on Android devices (-d <id> for one)
uv run scripts/devices.py install       # install built target apps onto selected devices (-d <id>, --platform, -f)
uv run scripts/devices.py delete        # uninstall target apps from selected devices (-d <id>, --platform)
uv run scripts/devices.py restart       # start/restart target app via Appium and wait for Gadget port (-d <id>)
uv run scripts/devices.py test-agent    # run agent unit tests (frida-test, alias: test-unit) on Android or iOS
uv run scripts/devices.py test-integration  # run integration tests (pytest) on Android or iOS (-d <id>, --platform, -a)

cd frooky/agent
npm run build:dev:android               # rebuild the Android agent only
npm run build:dev:ios                   # rebuild the iOS agent only
npm run build:jsonSchema                # regenerate docs/schema/frooky-config.schema.json and frooky/frooky-config.schema.json
npm run lint                            # lint the TypeScript and JavaScript of the agent with oxlint (.oxlintrc.json); -- --fix applies the safe fixes
npm run test:android -- -U              # agent tests on the USB device or emulator; -- -D <serial> for one of several
npm run frida-test:android -- -U -g "toHex" ./src/shared   # only the tests of these files whose describe/it titles match the regex
npm run test:ios:simulator              # iOS agent tests, src/ios plus the shared ones, in the booted iOS Simulator on a Mac; test:ios -- -U on a USB device
npm run format                          # fix the formatting of all TS/JS/JSON/Markdown files of the repo; `npx prettier --write <files>` for some
python3 ../../.agents/skills/write-docs/check_docs.py --fix   # write the tables of contents of the Markdown files
```

`scripts/format_and_lint.py` runs no tests. It runs `ruff check`, `ruff format --check`, `pyright`, `npm run typecheck`, `lint`, `format:check` and `lint:md`, and checks the links and tables of contents of the docs, that the generated schemas are up to date, that the tables of known C functions, structs and system constants were generated after the last change of their part of `scripts/native_functions/`, that no file has an em dash, and that JSDoc comments are only in the hook-file input types. A failed check prints its output and its command.

Commands of rare tasks are in their skill: benchmarks and stress runs in `benchmarks`, the Swift ABI probe in `update-swift-abi`. The generators of the SDK tables are under [Rules](#rules), and the standalone agent for the plain `frida` CLI (`npm run build:watch:android`) is in [frooky/agent/README.md](frooky/agent/README.md).

Adding dependencies: Python: `uv add <pkg>` or `uv add --dev <pkg>` (managed in `pyproject.toml` and `uv.lock`). Node: `cd frooky/agent && npm install --save-dev <pkg>`; use no `--save-dev` for runtime dependencies that get bundled into the agent.

CI (`.github/workflows/`, overview in docs/develop.md, "CI") runs on every push and on pull requests from forks. `verify-host.yml` builds the wheel, runs the host unit tests and the checks of `scripts/format_and_lint.py`, and builds the standalone agent with all `docs/examples/`. The emulator and simulator workflows (`test-android.yml`, `test-agent-ios.yml`, `test-host-ios.yml`) run the agent and integration tests, but only when a file their tests use changes: add a file to the `paths:` of a workflow when a test starts to depend on it.

Tests that need a device (`npm run test:android`, `pytest tests/host/integration/android`) are covered by the `device-testing` skill: the environment, how a device is selected, and what to do when frooky can't connect. Remote devices have a name for `-d` in the gitignored `frooky-devices.yaml`, and their addresses never go into a committed file. Check `uv run scripts/devices.py list` before assuming a device is available. If none is, say so instead of skipping tests silently.

## Testing Guide

- **Run the affected agent tests while you change the agent** (`frooky/agent/`), on one device: `npm run frida-test:android -- -U <paths>` with the test files or folders next to the changed code, `-g <regex>` for single tests. They take seconds, so don't run the whole suite after every edit. With `FRIDA_TEST_REPORTER=failures` (or `--reporter failures`) frida-test prints only the failed tests and the summary: set it for every run of which you only need the result.
- **Run the full agent suite once when the change is finished, on all devices**: `uv run scripts/devices.py test-agent -a` (`npm run test:android -- -U` for one device). On several devices at once it prints only the failed tests and the summary of each device. Phones are ARM64, and hooking, stack traces and native code differ between platforms, Android versions and architectures, so the local x86_64 emulator alone isn't enough. Name each device that wasn't reachable. Run the suite earlier for a change to code that most tests use (`HookManager`, `FrookyAgent`, `src/shared/utils.ts`). Changes to docs or host code only don't need it.
- **Run `uv run scripts/format_and_lint.py` and `uv run pytest tests/host/unit` after a change to Python code** (`frooky/`, `scripts/`, `tests/host/unit/`), and before you call any change finished. Neither needs a device.
- **Integration tests only cover what needs the host, the agent and a real app together**: the CLI and Frida options (attach, spawn, runtimes, `-l` scripts), `--watch`, the events of one run end to end, timing while the app starts or loads libraries, and one-way hook-resolution checks over `docs/examples/`. Keep behavioral tests self-contained with inline YAML rather than coupling them to `docs/examples/`. Test a single hook-file feature, decoder, setting, or OS/SDK API lookup with an agent test next to the code instead; it runs on a device too, in a fraction of the time.
- **Only run affected integration tests when agent or host changes**: they use Appium and the target apps, so run the tests the change affects (`uv run scripts/devices.py test-integration -k <pattern>`), not the entire suite. The `device-testing` skill has the options for devices and Appium.

## Run in Parallel, Don't Block

**Parallel is the default:** before you run a second command, ask what else can run at the same time, and give a reason to yourself for everything that runs alone. This holds for commands, tests, scripts, CI workflows and the steps of a skill. Parallel means the same tests, not fewer: check the exit code of each command.

- **Stability comes first.** Only run things at the same time that share nothing: no app, device, output file, build folder or port. If you aren't sure, or a parallel run fails and the same run alone passes, run them one after the other. A result that isn't reliable costs more time than waiting, so never add retries, longer timeouts or skipped tests to make a parallel run pass.
- **Bundle hook files: one run per app, never one run per hook file.** `frooky` takes any number of hook files, and most of a run is starting the app and installing the hooks. All 35 examples of an app take 5 seconds in one run, as long as a single one of them. Each event names its hook files in `hookFiles`, and `session-end` counts the events of each hook, so split the output per file afterwards. The commands are in the `device-testing` skill, "Run many hook files at once". Only these need a run of their own:
  - hook files with [`set`](docs/set-values.md) and `-l` scripts, which change what the app does and so the events of the others
  - examples that crash or end the app, and options that hold for the whole run (`-m`, `--runtime`, spawn or attach)
  - a benchmark, and the one hook file that you suspect when a bundle fails: halve the bundle to find it
- **Use every device:** different apps, or two halves of the hook files, on two emulators at once. `scripts/devices.py test-agent -a`, `test-integration -a`, `prepare`, `install` and `delete` already work on all devices in parallel where it's safe: use them instead of one call per device.
- **Checks together:** start `scripts/format_and_lint.py`, which runs its checks at the same time, the host unit tests, and a test run on each device in one go. Builds of the Android and the iOS agent can run at the same time, also next to the checks.
- **Never block on something slow:** run device tests, benchmarks and target app builds in the background, and go on with work that doesn't depend on them. Wait only for a result that the next step needs, and for a state (`Hooks ready` in the log, `mastgTest finished` in logcat), never for a fixed time.
- **In new code too:** a script that does the same for several devices, files or platforms does it in a `ThreadPoolExecutor`, with the name of the device in each line. A CI workflow has a job for each part that doesn't need the result of another one, and starts what takes long, e.g. the boot of a simulator, first.
- **Measure a change that is meant to save time.** Building the target apps at the same time doesn't: Gradle and Xcode already use every core for one app.
- **One after the other, as they disturb each other:**
  - `npm ci` and `scripts/compile_agent.py` (which runs it) before anything that uses `node_modules`, and generators or `npm run format` before the checks of their output.
  - Two builds of the agent of one platform, standalone ones too: they write the same `dist/agent-<platform>.js`.
  - **Never several tests or frooky runs on the same app of one device at the same time:** each restarts the app and kills the other's, so the results of both are wrong. Bundle them into one run instead, or use another device. Two test suites on one device wait for each other too, also with different apps, as only one app is in the foreground. Integration tests on several Android devices of one adb server too, so leave out `-j`.
  - Benchmarks and stress runs: only at the same time on different physical devices, never on two emulators or simulators of one computer, and with nothing else running there, or the numbers are wrong (`benchmarks` skill).
- While a check runs, don't edit the files it reads: work on docs or another component, or run it again afterwards.

## Target Apps

The integration tests and `docs/examples/` run against our own apps in `tests/target-apps/<platform>/<app>/`, never against system libraries or third-party apps: a situation a test needs belongs in a target app. Never edit `<app>/build/` and `dist/`, which are generated, and build and install only with `scripts/target_apps.py` and `scripts/devices.py`, not with Gradle or `adb`. Read the `target-apps` skill before changing an app.

## Rules

- **Build order:** the agent must be compiled before `uv build`; the wheel bundles `frooky/agent/dist/`. A stale `dist/` means the host runs old agent code, so rebuild after any agent change before testing through `frooky`.
- **Generated files, never edit by hand.** A generated TypeScript file is named `*.generated.ts`, which Prettier, oxlint and `.gitattributes` match by this suffix: name a new one so. A generated JSON file is listed by its path in `.prettierignore` and `.gitattributes`.
  - `docs/schema/frooky-config.schema.json` and `frooky/frooky-config.schema.json`: edit the TS input types, then `npm run build:jsonSchema` (`frooky/agent/scripts/generateJsonSchema.ts`). VS Code uses `docs/schema/frooky-config.schema.json` for YAML autocompletion, and the Python host validates hook files against `frooky/frooky-config.schema.json`.
  - `frooky/_version.py`: from git tags via setuptools-scm. Never edit version numbers.
  - `frooky/agent/src/ios/swift/frozenSwiftTypes.generated.ts`, `frooky/agent/src/ios/native/decoders/importedCTypes.generated.ts` and `frooky/ios-enums.json`: the `@frozen` Swift types, the C enums, option sets and typed constants of the iOS SDK, and the names and values of these enums (only on the host, which replaces `enum` in a hook file by them, so the agent needs no table), by `uv run scripts/generate_ios_sdk_tables.py` on a Mac with the newest Xcode (`update-swift-abi` skill). No CI workflow generates or checks them: the developer who changes Xcode or the scripts runs it and commits them.
  - `frooky/agent/src/android/native/decoders/androidKnownFunctions.generated.ts` and `frooky/agent/src/ios/native/decoders/iosKnownFunctions.generated.ts`: the C functions native hooks decode without `params` and `returns`. Add a function to `scripts/native_functions/platform.yaml` (public API of the NDK and the iOS SDK) or `third_party.yaml` (libraries the platforms ship: BoringSSL, SQLite), then run `uv run scripts/generate_android_sdk_tables.py` (any OS with the Android NDK) and `uv run scripts/generate_ios_sdk_tables.py` (Mac). Only add public, stable C functions.
  - `androidSystemConstants.generated.ts` and `iosSystemConstants.generated.ts` in the same two folders: the constants of system calls (`{ bitmask: openFlags }`, ...) and the names of `errno`, with the values of every architecture, as some differ between arm64 and x86_64. Add a constant or a set of them to `scripts/native_functions/system_constants.yaml`, then run the same two scripts. Never write such a value into the agent by hand.
  - `androidKnownStructs.generated.ts` and `iosKnownStructs.generated.ts` in the same two folders: the structs of the C library that native hooks decode without a definition in `types`, with the type and offset of each field on every architecture. Add a struct or a field to `scripts/native_functions/structs.yaml`, then run the same two scripts. Only add structs of a public, stable API, and never write an offset or a size by hand.
  - Each of these six tables has a hash in its header, of the part of the YAML files that its platform uses: a function, constant or field of Android only leaves the iOS tables valid, so it needs no Mac. The `sdk-tables` check of `scripts/format_and_lint.py` fails for a table generated from an older list: it needs no SDK, so it doesn't see a new NDK or Xcode. Run the scripts after a new NDK or Xcode too.
- **The hook-file format is the public API.** Any change to it must update the types, the generated JSON schemas, the pages in `docs/`, `docs/examples/`, the README, and the skill for users in `skills/frooky/`. Use the `change-hook-schema` skill.
- **One registry per platform and language** lists what frooky knows about classes, types and functions: `javaRegistry.ts`, `androidNativeRegistry.ts`, `iosNativeRegistry.ts`, `objcRegistry.ts` and `swiftRegistry.ts`. Some duplicated data in them is better than SDK scripts and registries that are hard to maintain, see [frooky/agent/AGENTS.md](frooky/agent/AGENTS.md), "Decisions".
- **Built-in decoders must not change the flow or the state of the app.** What frooky decodes on its own changes no object, and the only code of the app that it runs is the text of an object (`toString()`, `description`). Only a decoder that a hook file names can do more. The rule for each language is in [frooky/agent/AGENTS.md](frooky/agent/AGENTS.md), "Decisions", and the steps for a new decoder in the `add-decoder` skill.
- **A decoder that a hook file can name is a primitive.** It works on Android and iOS, on every value that it fits: `hex` on all bytes and numbers, `fd` on an `int` of C. A decoder for one class or one platform, e.g. `cursor`, has no public name: only an entry of a registry uses it. What differs between the platforms is an option of a primitive, e.g. the constants in `{ bitmask: openFlags }`, and what a declared type already says needs no decoder (`struct sockaddr *`). Only frooky's own tables also name `openFlags` or `sockaddr` alone (`TableDecoderName`).
- **No decoder shows bytes as another type,** e.g. a `byte[]` as a certificate: a hook file hooks a method whose type says what the value is, e.g. `CertificateFactory.generateCertificate` or `SecCertificateCreateWithData`. Don't propose `as` or `certificate` again.
- **`callerFilter` asks where a call comes from,** and each language answers in its own way: a Java hook by the classes and methods on the Java stack, every other hook by the module that makes the call. One setting for both is intended: don't propose to split or rename it.
- **A decoder name with a `/` is reserved.** The name of a built-in decoder has only letters and digits (`hex`, `utf16`), and a host unit test checks it. A name with a `/` (`acme/jwt`, also as the key of `decoder: { acme/jwt: ... }`) is for decoders that frooky doesn't include, and `frooky/` for those of the frooky project. Neither exists yet: the host rejects them with a message of its own (`reserved_decoder_hint()`), so adding them later breaks no hook file.
- **Versions follow semantic versioning strictly:** PATCH for bug fixes only, MINOR for a new feature that breaks nothing (a CLI option, a hook-file field, a decoder, a field in the output events), MAJOR for a breaking change to the hook-file format, the CLI or the output events, of which the release notes say what breaks. frooky is used in production, so PATCH and MINOR already mean this while the version is `0.x`. `1.0.0` is released on purpose, together with frida-test, and not because a change is breaking: until then a breaking change bumps MINOR. The maintainer sets the version with a git tag and publishes: name the part a change needs when asked for release notes, but don't create tags or edit version numbers.
- **Swift is a preview, iOS isn't.** Swift hooks build on `frida-swift-bridge` 4, which is itself a preview (`4.0.0-preview.1`): label them "preview" in the docs, never "beta", and don't label iOS, Objective-C hooks or native hooks on iOS. The iOS agent tests (`npm run test:ios:simulator`), integration tests (`tests/host/integration/ios/`) and CI workflows need a Mac with Xcode, which the devcontainer isn't, but it reaches the Simulator or an iPhone through Frida Gadget (docs/develop.md, "Testing on iOS"). Don't claim iOS behavior that the source doesn't show, and check the `# Expected` events of `docs/examples/ios/` against a real run. `npm run test:android` runs no iOS tests; the shared tests run on both platforms, so keep them platform-independent (see [frooky/agent/AGENTS.md](frooky/agent/AGENTS.md)). Changes to shared code must keep `npm run typecheck` and `npm run build:dev:ios` passing.
- Use `npm ci`, not `npm install`, unless you are adding a dependency. CI uses Node 26 and Python 3.14; minimum Python is 3.12 (Ubuntu 24.04 LTS).
- **The repository is `https://github.com/frooky-org/frooky`.** Use this URL in links, badges, the package metadata and the skill for users, not the URL of a fork.
- Use `git --no-pager` for git commands.
- **No git commits/pushes:** Never run `git commit` or `git push`. Only inspect changes (`git status`, `git diff`). All staging, committing, and pushing is done by the user.

## Conventions

- Python: ruff, pyright in `standard` mode (also for `tests/host`), double quotes, `from __future__ import annotations`. Host unit tests live in `tests/host/unit/` and mirror the module layout. The line length stays at 320.
- TypeScript, JavaScript, JSON and Markdown: Prettier with the root `.prettierrc` (`npm run format` in `frooky/agent`); YAML is not checked. TypeScript tests sit next to the code as `*.test.ts`.
- TypeScript: oxlint with the rules of `frooky/agent/.oxlintrc.json` (`npm run lint`). Import what is only used as a type with `import type`, and mark a member that overrides one of the base class with `override`. Turn a rule off in `.oxlintrc.json` with the reason, or for one line with `// oxlint-disable-next-line <rule>`.
- **New dependencies need a reason.** Don't add a linter, a checker or another development tool without asking: first try a stricter setting of ruff, pyright, `tsc` or oxlint.
- Docs: Markdown in `docs/`, for technical readers: the common case first, short, neutral, and each fact in one place with links from everywhere else. Read the `write-docs` skill before changing or adding a page, also for a small addition. It says which page a topic belongs to, and has a script that checks links and tables of contents. Every hook-file feature has an example in `docs/examples/` with a `# Docs:` link to the upstream API.
- **No em dashes (`U+2014`):** Never use em dashes anywhere in docs, comments, strings, or commit messages. Use colons, commas, parentheses, semicolons, or plain hyphens (`-`) instead.
- **Declare a function or a method exactly as its specification does**, in `docs/examples/`, the pages of `docs/` and the skill for users: the same types, also `const`, in the same order, e.g. `const struct sockaddr *addr` of `connect(2)` and not a `void *`. For a function of a target app, its source is the specification. frooky should decode as much as possible from an official declaration alone ([design goals](docs/design-goals.md#use-the-standards-of-the-platform)), so an example of a decoder needs a function whose real type doesn't say enough, e.g. the `const void *` of `sqlite3_bind_text16` for `utf16`. The last parameters can be left out. If frooky doesn't know a type name of a specification, add it to the registry of the platform.
- **Quotes in YAML only where YAML needs them:** `[const char *, path]` and `[NSString *, name]`, but `"byte[]"`, `"char *const []"`, `"String?"`, `"-setObject:forKey:"` and a value that starts with `*`, e.g. `"*_MODE"` ([YAML rules](docs/hook-files.md#yaml-rules)).
- **Examples use public APIs of the platform**, e.g. `java.io.File` or `android.net.Uri`, which readers know, in the pages of `docs/` and in `docs/examples/`. Use a class or method of a target app only to show how values of a type are decoded, or for what no platform API shows, e.g. an own class loader or a map of the app. The target app calls the platform API, so that the example has events.
- **A decoder in an example is needed, and fits every value of the hooked function**, not only the one that the target app passes: no decoder for a certificate on a function that decodes any base64 text.
- Examples in `docs/examples/<platform>/<kind>/<topic>/` run against the target apps and document their events in `# Expected` comments. The host unit tests check that every example is a valid hook file, and `test_examples.py` checks that they resolve against the target apps without missing (`not found`) hooks, without coupling behavioral assertions to example files. The repository is public, so an example never mentions the setup of its author ("on this Mac"): name only the platform, e.g. `(iOS device)` or `(iOS Simulator)`. Keep the `# Expected` comments true when the output changes, and add methods or functions to the target apps when an example needs them. Changing a native target app moves its functions, so update the examples' `offset:` hooks afterwards (`update-native-offsets` skill).
- Code comments:
  - **Default to no comment.** Do NOT add a comment or docstring to every function, method, class, type, or field. Most functions and types should have no comment at all.
  - **Comments vs. naming:** Prefer meaningful variable/function names and small helpers over explanatory comments. Never write a comment that duplicates or paraphrases the code, its signature, or its type.
  - **Only comment what the code cannot say itself:** _why_ unidiomatic code or a workaround is needed, non-obvious invariants, platform/ABI/Frida quirks, concurrency or re-entrancy constraints, external references/source links, or incomplete implementations (`TODO`).
  - **Keep comments short and clear:** Usually 1-2 lines, never multi-paragraph essays. If a comment feels hard to write, simplify the code instead. Capitalize sentences and end them with a full stop.
  - **Describe current behavior only:** Never reference old behavior, fixed bugs, or history ("used to", "regression", "previously", "instead of the old ..."), and leave that out of test names too. Bugfix context belongs in the commit message; in code, state the invariant or platform constraint. No commented-out code.
  - **JSDoc (`/** */`) vs. `//`:** In TypeScript, when a comment is actually needed, use plain `//`. Reserve JSDoc (`/** */`) strictly for the public hook-file input types (`frookyConfig.ts`, `frookyMetadata.ts`, `frookySettings.ts`, `decoders/decodable.ts`, `inputParsing/input*.ts`), which `generateJsonSchema.ts` turns into the JSON schema (no `@param`/`@returns` blocks). In Python, skip docstrings unless the function/class has a non-obvious contract or constraint that its name and types don't convey.
- Output events are NDJSON; each line is a JSON object (one event per line), unless `--format json` writes them as one JSON array. See `docs/output.md`.
- Commit and release messages: print them only when asked, never commit, and never add a `Co-Authored-By:` trailer or any other attribution to an AI model or tool, also not when a tool's own instructions ask for one. Their format is in the `write-messages` skill.
- Benchmark results: always show them in the table style of the `write-messages` skill ("Benchmark tables"), in replies, commit messages, release notes and docs.

## Skills

Task-specific instructions live in `.agents/skills/<name>/SKILL.md` (the Agent Skills format; `.claude/skills` is a symlink to the same folder). **Before starting a task that matches one of these, read its `SKILL.md` in full and follow it**, even if your tool doesn't load skills automatically:

- [`change-hook-schema`](.agents/skills/change-hook-schema/SKILL.md): add or change a field in the hook-file format.
- [`add-decoder`](.agents/skills/add-decoder/SKILL.md): add a Java or native value decoder.
- [`device-testing`](.agents/skills/device-testing/SKILL.md): run agent and integration tests against an emulator or device, or find out why frooky can't connect, hooks don't fire or agent changes have no effect.
- [`target-apps`](.agents/skills/target-apps/SKILL.md): change, build or install a target app, or add a test situation to one.
- [`write-messages`](.agents/skills/write-messages/SKILL.md): write a commit message or release notes, or show benchmark results.
- [`benchmarks`](.agents/skills/benchmarks/SKILL.md): run a benchmark or stress run, or change the benchmark scripts or the numbers and tables of the performance pages.
- [`write-docs`](.agents/skills/write-docs/SKILL.md): add or change documentation: the README, `docs/` and the READMEs of subfolders.
- [`frooky`](skills/frooky/SKILL.md): write or review a frooky hook file for a given API, e.g. an example in `docs/examples/`, and check it. This is the skill for users of frooky, see [The Skill for Users](#the-skill-for-users).
- [`update-native-offsets`](.agents/skills/update-native-offsets/SKILL.md): update the hardcoded `offset:` values in `docs/examples` after changing or rebuilding a native target app.
- [`update-swift-abi`](.agents/skills/update-swift-abi/SKILL.md): on a Mac, after a new Xcode, iOS or Swift version, or to support a new kind of Swift value (e.g. `async`): regenerate the tables of the iOS SDK, run the Swift ABI probe again, compare its reports, and update frooky's rules, tests and `docs/swift-abi.md`.

### The Skill for Users

`skills/frooky/` is the skill that users of frooky install into their own agent, e.g. to write the hooks of a MASTG demo. `.agents/skills/frooky` is a symlink to it, so it is also the skill for the hook files of this repository. The other skills in `.agents/skills/` are for developing frooky and aren't published.

- **It works without this repository.** It links to the docs by their URL on GitHub, never by a path, and has what a writer needs most in its own `references/`. Here, read the page in `docs/` that a URL names.
- **It only states what the docs state.** A fact has its home in `docs/` ([write-docs](.agents/skills/write-docs/SKILL.md)); the skill has the workflow, the rules and a short reference. Change both when the hook-file format or a measured factor changes.
- **Its YAML is checked.** The host unit tests validate every hook file and hook collection in its `yaml` blocks, so write an example as a whole collection where possible.
- **Its factors are rounded** from `docs/performance.md` ("about 5x", "up to 2x"), without measured times.
- **To validate a hook file**, without a device: `uv run frooky --validate <hook file>...`

**A rule the user states about the project** (an architecture decision, a convention, a rule for the hook-file format or the docs) **goes into this file, the `AGENTS.md` of a component or the matching skill**, where every tool and contributor finds it: not only into the private memory of one tool.
