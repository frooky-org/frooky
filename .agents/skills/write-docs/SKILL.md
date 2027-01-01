---
name: write-docs
description: Use when adding or changing documentation of frooky, meaning the README, anything in docs/ or a README of a subfolder, or an example hook file in docs/examples/, also when a code change makes a page wrong. Says where each topic belongs, how a page is structured, which style and formatting it has, the rules for examples, and how to check it.
---

# Write documentation

Readers are technical: pentesters who want a hook quickly, and developers of tools who need the exact format. They look for one answer. Put it in the first lines, and keep everything correct.

## Where a topic belongs

Each fact has **one** home. Everywhere else, link to it.

| Topic                                                                                                                                                   | Page                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What frooky is, one input/output example, installation, usage, platforms                                                                                | `README.md`                                                                                                                                                                                             |
| Index: general, platforms, languages                                                                                                                    | `docs/README.md`                                                                                                                                                                                        |
| Use cases, goals and non-goals                                                                                                                          | `docs/design-goals.md`                                                                                                                                                                                  |
| The hook file as a whole: structure, `metadata`, the kinds of hooks, precedence, validation, **the settings table**                                     | `docs/hook-files.md`                                                                                                                                                                                    |
| How to declare hooks: names, parameters, wildcards, inherited methods, subclasses                                                                       | `docs/hook-declaration.md`: first what the languages share, then a chapter per language with only what is special there                                                                                 |
| Several hooks on the same method or function                                                                                                            | `docs/multiple-hooks.md`                                                                                                                                                                                |
| The guide to decoders: what they are, which one a value gets and why, how to choose and configure one                                                   | `docs/decoders/README.md`                                                                                                                                                                               |
| What one named decoder does (`hex`, `fields`, ...)                                                                                                      | `docs/decoders/named-decoders.md`                                                                                                                                                                       |
| What one decoder setting does (`slice`, `maxLength`, ...)                                                                                               | `docs/decoders/settings.md`                                                                                                                                                                             |
| Where a setting is allowed, its default, and which level wins                                                                                           | `docs/hook-files.md`                                                                                                                                                                                    |
| What is special about the values of one language, for somebody who writes a hook file. Only a few known types as examples: the registry has all of them | `docs/decoders/<java\|native\|objc\|swift>.md`                                                                                                                                                          |
| The list of known C functions                                                                                                                           | `docs/known-functions.md`                                                                                                                                                                               |
| `argFilter`, `returnFilter`, `callerFilter`                                                                                                             | `docs/event-filters.md`                                                                                                                                                                                 |
| `javaStackTrace`, `nativeStackTrace`, skipped stack traces                                                                                              | `docs/stack-traces.md`                                                                                                                                                                                  |
| `set`: the value each type takes, pointers, where it applies, the risks                                                                                 | `docs/set-values.md`                                                                                                                                                                                    |
| Low-level functions, blocked functions, crashes, apps that end themselves                                                                               | `docs/app-stability.md`                                                                                                                                                                                 |
| When a hook is installed: `targetReady`, `installEarly`, `--delay`                                                                                      | `docs/hook-installation-timing.md`                                                                                                                                                                      |
| How long it takes to install a hook and to call it, events per second, the measured devices                                                             | `docs/performance.md`                                                                                                                                                                                   |
| Options, keys, watch mode, `-l` scripts, runtimes                                                                                                       | `docs/cli.md`                                                                                                                                                                                           |
| Fields of the events, output formats                                                                                                                    | `docs/output.md`                                                                                                                                                                                        |
| Android setups: `frida-server`, Frida Gadget                                                                                                            | `docs/android.md`                                                                                                                                                                                       |
| iOS setups and limits                                                                                                                                   | `docs/ios.md`                                                                                                                                                                                           |
| What frooky trusts: hook files, `-l` scripts, the app, the output file, a remote frida-server                                                           | `docs/security.md`                                                                                                                                                                                      |
| Frida's calls and their hook-file equivalents, for Frida users                                                                                          | `docs/frida-users.md`                                                                                                                                                                                   |
| How and why it works internally, source files                                                                                                           | `docs/under-the-hood/`: `README.md` for the startup, life of a hook, filters, `set`, `decoders.md`, `events.md`, `runtime.md` (scripts, runtimes, compiled C, detaching), and one page per kind of hook |
| What is outdated but worth keeping. No other page links there, and nobody updates it                                                                    | `docs/archive/`                                                                                                                                                                                         |
| Building, testing, writing a decoder, scripts                                                                                                           | `docs/develop.md`                                                                                                                                                                                       |
| All rules for writing a good hook file: what to hook, readable files and events, less noise, fast and stable hooks with the time that each rule saves   | `docs/best-practices.md`, and for AI agents `skills/frooky/SKILL.md`                                                                                                                                    |

Don't add a page for "more" or "additional" things. A new page needs a topic of its own and a row in `docs/README.md`: under General, a platform or a language.

## The README

It is the first page that people read, so review every change to it carefully. Keep its order: what frooky is (excerpt of the design goals), the structured input and output example, installation, usage, supported platforms, more information, thanks. Don't add details there: add a link, or replace something. Every command in it must work as it is written.

## Structure of a page

1. **One or two sentences** that say what the page covers.
2. **The table of contents**, for four or more `##` headings: a line `<!-- TOC -->` and a line `<!-- /TOC -->`. `check_docs.py --fix` fills it.
3. **The common case first**, with a short example. Then a table of the options, then details, limits and pitfalls.
4. **A link to the example file**, and to Under the Hood for the reasons.

**Under the Hood is optional reading.** Whoever uses frooky, writes hook files or reads the output must find everything on the other pages: what works, limits, side effects, missing events and what to do about them. A link there may only lead to the reasons. A new page there starts with the same note as the others.

Its reader is a curious developer who wants to know how frooky does something that no user has to care about, e.g. how `set` changes a value, or how a `callerFilter` works in Java. Explain the concept, with an example and the reason. Don't retell the code: no copied code, no walk through functions and variables. A line `**Sources:**` at the end of a chapter links the files.

Say what to do before why. Leave internals, e.g. class names of the agent, to Under the Hood.

## Style

- **Short:** one idea per sentence. Split or cut a paragraph or bullet of more than about 60 words. If you add a paragraph, look for one to remove.
- **Table** for things with the same attributes, **list** for independent facts with the key point in bold first, **text** for an argument.
- **Few list items, each of them worth reading.** A list outside Under the Hood has about two to five. Before you add one, check whether it fits into an existing one on the same topic. Leave out what is obvious, what the example or the table above already shows, and what another page says. A rare case that only needs an explanation belongs into Under the Hood, which can have more detail. A single item is text, not a list.
- **Neutral and technical:** state what frooky does, in plain English. Not allowed:
  - Marketing and praise, of frooky or of Frida: "powerful", "simply", "easily", "seamless", or numbers of tests and features to impress.
  - Slogans, aphorisms and contrasts for effect: "easy to start, deep when needed", "a wrong value is worse than a missing one", "X is powerful, but ...".
  - Sentences that only introduce the next one. Delete a sentence if no fact is lost.
  - "We", idioms and rhetorical questions. "You" is fine.
  - Wrong: "Frida is powerful, and it is easy to crash an app with it." Right: "frooky handles these details of hooking at runtime:", followed by the table.
  - Blaming other tools, e.g. "Frida pitfalls". Describe the situation, e.g. "classes that load later", not whose fault it is.
- **Correct:** check each statement against the code or a run, and describe only the current behavior. Say it if something isn't tested. Copy output from a real run.
- **Design goals are intent:** `docs/design-goals.md` and its excerpt in the README say what frooky is intended to be, and how it gets there. Word a goal as a goal ("should"), not as an achievement, and don't compare frooky with other tools.
- **In line with the design goals:** frooky observes. It isn't presented as a tool to bypass protections, to deobfuscate or to judge what it records (no findings, no severity); that is what a user's own `-l` script or other tools are for. Future plans are named as ideas, not promises.
- **Use cases:** `docs/design-goals.md` lists what frooky is used for, and the tools that could read its events. The README names only the main ones, in one sentence, and links there. A new use case goes into that table, not into the README.
- **No duplicates of changing facts:** versions, limits and timings have one home. A page that depends on them links there.

## Formatting

| What             | Convention                                                                                                                                                                                                                                    |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Name             | frooky in lowercase in text, also at the start of a sentence and in titles. `frooky` in code formatting only for the command, e.g. "run `frooky -h`", and in code. The CLI prints "Frooky" in its header: show it as printed                  |
| Preview          | Swift is "(preview)" in titles and tables. Only the README and `hook-declaration.md` explain why                                                                                                                                              |
| Status in tables | ✅ works, ⚠️ works with limits, ❌ doesn't work or isn't allowed, `-` doesn't apply. A page that needs more symbols explains them in a legend                                                                                                 |
| Callouts         | `> [!NOTE]`, `> [!IMPORTANT]`, `> [!WARNING]`, rarely. None in a row. A page about writing hooks has one `> [!TIP]` above its table of contents, with a link to the chapter of `docs/best-practices.md` that fits                             |
| Code blocks      | Always with a language, one of those in `MD040` of `.markdownlint.json`: `bash` for commands, `text` for output and logs, `typescript`, not `ts`. Lint rejects others                                                                         |
| JSON             | On several lines if it has more than 100 characters, as GitHub cuts longer lines. Short lines that a reader compares can stay below each other                                                                                                |
| YAML             | An empty line between the top-level keys (`metadata`, `types`, ...) and between hook collections. `[int, fd]` without spaces inside the brackets, quotes only where YAML needs them, see [Examples](#examples)                                |
| Example files    | The link text is only the file name, e.g. `03_arg_filter.yaml`, and the path starts with `./examples/`. For several platforms, one line "Examples:" with a link per platform                                                                  |
| Links            | Relative, starting with `./` or `../`. In YAML comments and skills the path from the repository root, e.g. `docs/decoders/named-decoders.md#hex-...`. In `skills/frooky/`, which users install without the repository, the full URL on GitHub |
| Units of a table | In the header row, not in the cells                                                                                                                                                                                                           |
| Dashes           | No em dashes                                                                                                                                                                                                                                  |

## Examples

These rules hold for `docs/examples/`, the YAML in the pages of `docs/`, and the skill for users.

- **Declare a function or a method exactly as its specification does:** the same types, also `const`, in the same order, e.g. `const struct sockaddr *addr` of `connect(2)` and not a `void *`. For a function of a target app, its source is the specification. The last parameters can be left out. If frooky doesn't know a type name of a specification, add it to the registry of the platform.
- **A decoder in an example is needed.** frooky should decode as much as possible from an official declaration alone ([design goals](../../../docs/design-goals.md#use-the-standards-of-the-platform)), so an example of a decoder needs a function whose real type doesn't say enough, e.g. the `const void *` of `sqlite3_bind_text16` for `utf16`.
- **A decoder fits every value of the hooked function,** not only the one that the target app passes: no decoder for a certificate on a function that decodes any base64 text.
- **Public APIs of the platform,** e.g. `java.io.File` or `android.net.Uri`, which readers know. Use a class or method of a target app only to show how values of a type are decoded, or for what no platform API shows, e.g. an own class loader or a map of the app. The target app calls the platform API, so that the example has events.
- **To explain a concept, show all its cases with one method,** e.g. `save()` as an implementation, inherited and in an interface: in a class diagram, and in a table of which call gives which event. Invented classes have the names of a real app, e.g. `TokenStore` and `SecureCache`, and not `Top`, `Foo` or `Car`.
- **Quotes in YAML only where YAML needs them:** `[const char *, path]` and `[NSString *, name]`, but `"byte[]"`, `"char *const []"`, `"String?"`, `"-setObject:forKey:"` and a value that starts with `*`, e.g. `"*_MODE"`.

For the files in `docs/examples/<platform>/<kind>/<topic>/`:

- **Every hook-file feature has an example,** with a `# Docs:` link to the upstream API. Only `metadata` has none, as `docs/hook-files.md` shows all of it.
- **It runs against a target app and documents its events** in `# Expected` comments, taken from a real run. Keep them true when the output changes, those of iOS too. Add a method or function to the target app when an example needs one (`target-apps` skill), and update the `offset:` hooks after a native target app changed (`update-native-offsets` skill).
- **Never mention the setup of the author** ("on this Mac"), as the repository is public: name only the platform, e.g. `(iOS device)` or `(iOS Simulator)`.
- **How they are tested:** the host unit tests check that every example is a valid hook file, and `test_examples.py` that its hooks are found in the target apps. Behavioral tests have their own inline YAML and never read an example.

## After a change

1. **Renamed or moved a heading or page?** Search the whole repository for the old name, not only `docs/`: `git grep -n "<page>\|<anchor>"`. Examples, skills, code comments and the JSON schema refer to the docs.
2. **Changed behavior?** Update every page that states it, including the matching part of `docs/under-the-hood/` and the `# Expected` comments of the examples. Take the events of all changed examples from one run per app (`device-testing` skill, "Run many hook files at once").
3. **New option, setting or page?** Add it to the tables in `docs/cli.md`, `docs/hook-files.md` or `docs/README.md`.
4. **Check.** CI runs the same checks (`verify-host.yml`):

   ```bash
   uv run python .agents/skills/write-docs/check_docs.py --fix   # writes the tables of contents
   (cd frooky/agent && npx prettier --write ../../docs/<page>.md)   # paths are relative to frooky/agent
   uv run scripts/format_and_lint.py prettier markdownlint docs  # formatting, lint, links, anchors, tables of contents
   uv run pytest tests/host/unit/test_docs.py                    # YAML blocks, tables of settings, decoders, options and output fields
   ```

   `test_docs.py` compares the docs with the schemas and the code. Every `yaml` block has to be a hook file or a part of one. Write a placeholder as `<method name>` or `<settings>`, and leave out constants with `, ...`: the test fills them in and still checks the keys. A block that is something else belongs into `OTHER_YAML` of the test, and a new language of code blocks into `LANGUAGES`. The test knows the column headers of the settings and decoder tables, so change them in both places.
