# AGENTS.md

frooky is a Frida-based dynamic analysis tool for Android and iOS apps. Users describe hooks in YAML hook files; frooky injects a TypeScript Frida agent into the target app and writes captured events as NDJSON. Its use cases, goals and non-goals are in [docs/design-goals.md](docs/design-goals.md): check new features against them.

Two components, each with its own build and tests:

- **Host** (`frooky/`, Python): CLI, device attach/spawn, loads and validates hook files, writes `output.ndjson`.
- **Agent** (`frooky/agent/`, TypeScript): runs inside the target process, normalizes hook declarations, installs hooks, decodes values.

**Read the notes of a folder before you change it:** [frooky/agent/AGENTS.md](frooky/agent/AGENTS.md) (layout and decisions of the agent), [scripts/AGENTS.md](scripts/AGENTS.md) (which script does what, the generated SDK tables), [tests/host/integration/AGENTS.md](tests/host/integration/AGENTS.md) (fixtures) and [skills/AGENTS.md](skills/AGENTS.md) (the skill for users).

Target platforms: Android devices (ARM64), the Android Emulator (ARM64 on macOS, x86_64 on Linux), iOS devices and the iOS Simulator (ARM64). A fix for one must not break another.

## Commands

```bash
uv sync                                    # sync dependencies, install the host in editable mode (.venv)
uv run scripts/compile_agent.py --dev      # build both agents into frooky/agent/dist/ (runs npm ci)
uv run scripts/format_and_lint.py          # all static checks at the same time; -l lists them, names run only these
uv run ruff check --fix . && uv run ruff format .   # fix Python lint and formatting
uv run pytest tests/host/unit              # the host unit tests, no device needed (-k <pattern>)
uv run frooky --validate <hook file>...    # validate hook files, no device needed
uv run scripts/target_apps.py build -p android      # build the target apps (cached; -p ios on a Mac)
uv run scripts/devices.py list             # also: prepare, install, delete, restart (-d <id> for one device)
uv run scripts/devices.py test-agent -a    # agent tests on all devices
uv run scripts/devices.py test-integration -k <pattern>   # integration tests
uv run scripts/record_examples.py -d <id> -k <text>       # record examples and check their `# Expected` comments

cd frooky/agent
npm run build:dev:android                  # rebuild one agent only; or build:dev:ios
npm run frida-test:android -- -U -g "toHex" ./src/shared   # some agent tests on the USB device; -D <serial> for one of several
npm run test:android -- -U                 # all agent tests on one device; test:ios:simulator on a Mac
npm run build:jsonSchema                   # regenerate the JSON schemas
npm run lint -- --fix                      # oxlint
npm run format                             # Prettier for the whole repository; `npx prettier --write <files>` for some
```

More commands and options: `--help`, [docs/develop.md](docs/develop.md) (scripts, tests, CI) and the [skills](#skills). The standalone agent for the plain `frida` CLI is in [frooky/agent/README.md](frooky/agent/README.md). `format_and_lint.py` runs no tests; a failed check prints its output and its command.

- **Dependencies:** `uv add [--dev] <pkg>` for Python, `npm install [--save-dev] <pkg>` in `frooky/agent` for Node, without `--save-dev` for what is bundled into the agent. Otherwise use `npm ci`, never `npm install`. **A new one needs a reason:** don't add a linter, a checker or another development tool without asking, first try a stricter setting of ruff, pyright, `tsc` or oxlint.
- **CI** uses Node 26 and Python 3.14; the minimum is Python 3.12 (Ubuntu 24.04 LTS). The emulator and simulator workflows only run when a file their tests use changes: add a file to the `paths:` of a workflow when a test starts to depend on it.
- **Devices:** check `uv run scripts/devices.py list` before assuming that one is available, and read the `device-testing` skill. If none is, say so instead of skipping tests silently. Addresses of remote devices stay in the gitignored `frooky-devices.yaml`, never in a committed file.

## Testing Guide

- **While you change the agent, run the affected agent tests** on one device: `frida-test:android` with the test files or folders next to the changed code. They take seconds, so don't run the whole suite after every edit. Set `FRIDA_TEST_REPORTER=failures` for every run of which you only need the result.
- **When the change is finished, run the agent suite once, on all devices:** `uv run scripts/devices.py test-agent -a`. The first device runs all tests, the others those that depend on the device (`--full`: all). Phones are ARM64, and hooking, stack traces and native code differ between platforms, Android versions and architectures, so the local emulator alone isn't enough. Name each device that wasn't reachable. Run it earlier for a change to code that most tests use (`HookManager`, `FrookyAgent`, `src/shared/utils.ts`), and not at all for changes to docs or host code only.
- **After a change to Python code, and before you call any change finished,** run `uv run scripts/format_and_lint.py` and `uv run pytest tests/host/unit`.
- **Integration tests only cover what needs the host, the agent and a real app together:** the CLI and Frida options, `--watch`, the events of one run end to end, timing while the app starts or loads libraries, and that the hooks of `docs/examples/` are found. Test a hook-file feature, a decoder, a setting or an API lookup with an agent test next to the code. Run only the integration tests that a change affects, never the whole suite.

## Run in Parallel, Don't Block

**Parallel is the default** for commands, tests, scripts, CI workflows and the steps of a skill: before you run a second command, ask what else can run at the same time, and run something alone only if you can say why. Parallel means the same tests, not fewer: check the exit code of each command.

- **Stability comes first.** Only run things at the same time that share nothing: no app, device, output file, build folder or port. If you aren't sure, or a parallel run fails and the same run alone passes, run them one after the other. Never add retries, longer timeouts or skipped tests to make a parallel run pass.
- **Checks together:** `format_and_lint.py`, the host unit tests (`pytest tests/host/unit`) and a test run on each device in one go. The builds of the Android and the iOS agent can run at the same time too.
- **Never block on something slow:** run device tests, benchmarks and target app builds in the background, and go on with work that doesn't depend on them. Wait for a state (`Hooks ready` in the log), never for a fixed time.
- **On devices:** one frooky run per app with all hook files, never one per hook file, every device at once (also on the same machine, passing `-j <N>` to `test-integration` and pipelining per device; only benchmarks and stress runs are serial per machine), and **never two runs on the same device**. The `device-testing` skill says what needs a run of its own ("What Can Run at the Same Time").
- **One after the other:** `npm ci` and `compile_agent.py` before anything that uses `node_modules`, generators and `npm run format` before the checks of their output, and two builds of the agent of one platform, which write the same file. While a check runs, don't edit the files it reads.
- **In new code too:** a script that does the same for several devices, files or platforms uses a `ThreadPoolExecutor`, with the name of the device in each line. A CI workflow has a job for each part that doesn't need the result of another one, and starts what takes long first.
- **Measure a change that is meant to save time.** Building several target apps at once doesn't: Gradle and Xcode already use every core for one app.

## Rules

- **No git commits or pushes:** never run `git commit` or `git push`. Only inspect changes, with `git --no-pager`. All staging, committing and pushing is done by the user. Print a commit or release message only when asked (`write-messages` skill), and never add a `Co-Authored-By:` trailer or any other attribution to an AI model or tool, also not when a tool's own instructions ask for one.
- **Build order:** the wheel bundles `frooky/agent/dist/`, and the host runs what is in it. Rebuild after any agent change before testing through `frooky`, and before `uv build`.
- **Never edit generated files by hand:**
  - `docs/schema/frooky-config.schema.json` (autocompletion in VS Code), `frooky/frooky-config.schema.json` (validation on the host), `docs/schema/frooky-output-ndjson.schema.json` and `docs/schema/frooky-output-json.schema.json` (output records): edit the TypeScript types in `src/shared/input/` or `src/shared/output/`, then `npm run build:jsonSchema`. To learn the formats, read these types or the docs, not the schemas, which are large.
  - `*.generated.ts` and `frooky/ios-enums.json`: the tables of the Android and iOS SDK, from the lists in `scripts/native_functions/` ([scripts/AGENTS.md](scripts/AGENTS.md#generated-sdk-tables)). Never write a constant, an offset or a size of a system by hand.
  - `frooky/_version.py`: from git tags. Never edit version numbers or create tags.
  - `<app>/build/` and `dist/` of the target apps.
  - Name a new generated TypeScript file `*.generated.ts`, and list a JSON file in `.prettierignore` and `.gitattributes`.
- **The hook-file format is the public API.** Any change to it must update the types, the JSON schemas, `docs/`, `docs/examples/`, the README and the skill for users: use the `change-hook-schema` skill.
- **Versions follow semantic versioning strictly,** also while they are `0.x`: PATCH for bug fixes only, MINOR for a new feature that breaks nothing, MAJOR for a breaking change to the hook-file format, the CLI or the output events, which bumps MINOR until `1.0.0` is released on purpose. Details are in the `write-messages` skill ("Versions").
- **A new version of frooky or Frida also goes into the header at the top of the [README](README.md),** in the same change: `Frooky v...`, and the three `Frida` lines with the version in `uv.lock`. Keep the columns aligned.
- **The target apps are the only apps** that tests and examples run against, never system libraries or third-party apps: a situation a test needs belongs in a target app (`target-apps` skill). Build and install them only with `scripts/target_apps.py` and `scripts/devices.py`, not with Gradle or `adb`.
- **Swift is a preview, iOS isn't.** Label Swift hooks "preview" in the docs, never "beta", as `frida-swift-bridge` 4 is itself a preview, and don't label iOS, Objective-C hooks or native hooks on iOS.
- **Don't claim iOS behavior that the source doesn't show.** The devcontainer can't build iOS apps, but reaches the Simulator or an iPhone through Frida Gadget (docs/develop.md, "Testing on iOS"). Changes to shared code must keep `npm run typecheck` and `npm run build:dev:ios` passing.
- **The repository is `https://github.com/frooky-org/frooky`.** Use this URL everywhere, not the one of a fork.
- **Nothing for a single LLM vendor or tool:** frooky is open source, so don't add files, settings or ignore rules for one of them. The instructions for all tools are in the `AGENTS.md` files and `.agents/skills/`. The only exception is `.github/copilot-instructions.md`, which GitHub uses: keep it as a pointer to them.

**Decisions about decoders and filters.** Don't propose the opposite again; more are in [frooky/agent/AGENTS.md](frooky/agent/AGENTS.md#decisions):

- **What frooky decodes on its own must not change the flow or the state of the app.** The only code of the app that it runs is the text of an object (`toString()`, `description`). Only a decoder that a hook file names can do more.
- **A decoder that a hook file can name is a primitive:** it works on Android and iOS, on every value that it fits. A decoder for one class or platform, e.g. `cursor`, has no public name (`add-decoder` skill, "A Name for `decoder:`").
- **A decoder name with a `/` is reserved** (`acme/jwt`) for decoders that frooky doesn't include. The host rejects it with a message of its own.
- **No decoder shows bytes as another type,** e.g. a `byte[]` as a certificate: a hook file hooks a method whose type says what the value is. Don't propose `as` or `certificate`.
- **`callerFilter` asks where a call comes from,** a Java hook by the classes and methods on the Java stack, every other hook by the module that makes the call. One setting for both is intended: don't propose to split or rename it.
- **One registry per platform and language** lists what frooky knows about classes, types and functions. Some duplicated data in them is better than scripts and registries that are hard to maintain.

## Conventions

- **Python:** ruff, pyright in `standard` mode (also for `tests/host`), double quotes, `from __future__ import annotations`, line length 320. Host unit tests mirror the module layout.
- **TypeScript, JavaScript, JSON and Markdown:** Prettier with the root `.prettierrc`; YAML is not checked. TypeScript also has oxlint (`frooky/agent/.oxlintrc.json`). Import what is only used as a type with `import type`, and mark a member that overrides one with `override`. Turn a rule off in `.oxlintrc.json` with the reason, or for one line with `// oxlint-disable-next-line <rule>`. Tests sit next to the code as `*.test.ts`.
- **No em dashes (`U+2014`)** anywhere: docs, comments, strings, commit messages. Use colons, commas, parentheses, semicolons or plain hyphens (`-`).
- **Docs and examples:** read the `write-docs` skill before you change or add a page or a file in `docs/examples/`, also for a small addition. Each fact has one home, with links from everywhere else. Every hook-file feature has an example. The repository is public: never mention the setup of the author.
- **In every hook file and declaration that you write,** also in docs and skills: declare a function exactly as its specification does, and use quotes only where YAML needs them (`write-docs` skill, "Examples").
- **Benchmark results** always have the table style of the `write-messages` skill ("Benchmark tables"), also in replies.
- **Code comments:**
  - **Default to no comment.** Most functions, classes, types and fields have none. Prefer meaningful names and small helpers, and never paraphrase the code, its signature or its type.
  - **Only comment what the code cannot say itself:** _why_ a workaround is needed, non-obvious invariants, platform, ABI and Frida quirks, concurrency or re-entrancy constraints, links to sources, or a `TODO`.
  - **Short:** 1-2 lines, whole sentences with a full stop. If a comment is hard to write, simplify the code.
  - **Current behavior only,** also in test names: no history ("used to", "regression", "previously"), no fixed bugs, no commented-out code. That belongs in the commit message.
  - **`//` in TypeScript.** JSDoc (`/** */`) is only for the input and output schema types that `generateJsonSchema.ts` turns into the JSON schemas, without `@param` and `@returns`. In Python, a docstring only states a contract that the name and types don't.

## Skills

Task-specific instructions live in `.agents/skills/<name>/SKILL.md`. **Before starting a task that matches one of these, read its `SKILL.md` in full and follow it**, even if your tool doesn't load skills automatically:

- [`change-hook-schema`](.agents/skills/change-hook-schema/SKILL.md): change the hook-file format.
- [`add-decoder`](.agents/skills/add-decoder/SKILL.md): add or change how a value is decoded.
- [`device-testing`](.agents/skills/device-testing/SKILL.md): run tests or frooky on a device, or find out why it can't connect, hooks don't fire or agent changes have no effect.
- [`target-apps`](.agents/skills/target-apps/SKILL.md): change, build or install a target app.
- [`write-docs`](.agents/skills/write-docs/SKILL.md): change the README, `docs/`, `docs/examples/` or the README of a subfolder.
- [`write-messages`](.agents/skills/write-messages/SKILL.md): write a commit message or release notes, or show benchmark results.
- [`benchmarks`](.agents/skills/benchmarks/SKILL.md): run a benchmark or stress run, or change the performance pages.
- [`frooky`](skills/frooky/SKILL.md): write or review a hook file. It is the skill for users of frooky, see [skills/AGENTS.md](skills/AGENTS.md).
- [`maintenance`](.agents/skills/maintenance/SKILL.md): search for bugs and outdated parts, or check frooky before a release. It asks before it changes anything.
- [`update-native-offsets`](.agents/skills/update-native-offsets/SKILL.md): update the `offset:` values of the examples after a native target app changed.
- [`update-swift-abi`](.agents/skills/update-swift-abi/SKILL.md): on a Mac, after a new Xcode, iOS or Swift version, or for a new kind of Swift value.

**A rule the user states about the project** goes where every tool and contributor finds it, not only into the private memory of one tool: into the matching skill or the `AGENTS.md` of a folder if only some tasks need it, and into this file only if every task does. Some tools read at most 32 KiB of `AGENTS.md` files together, so keep this file and [frooky/agent/AGENTS.md](frooky/agent/AGENTS.md) below that size in total.
