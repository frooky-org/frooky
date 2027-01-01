---
name: write-docs
description: Use when adding or changing documentation of frooky, meaning the README, anything in docs/, a README of a subfolder, or an example hook file in docs/examples/, also when a code change makes a page wrong. Says where a topic belongs, which structure, style and formatting a page has, the rules for examples, and how to check it.
---

# Write documentation

Readers are technical: pentesters who want a hook quickly, and developers of tools who need the exact format. They look for one answer. Put it in the first lines, and keep everything correct.

## Where a topic belongs

Each fact has **one** home. Everywhere else, link to it.

- **`README.md`:** what frooky is, one input and output example, installation, usage, platforms. **`docs/README.md`:** the index.
- **`docs/design-goals.md`:** use cases, goals and non-goals.
- **Hook files:**
  - `hook-files.md`: structure, `metadata`, kinds of hooks, validation, and **the settings table:** where a setting is allowed, its default, and which level wins
  - `hook-declaration.md`: names, parameters, wildcards, inherited methods, subclasses. First what the languages share, then a chapter per language with only what is special there
  - `multiple-hooks.md`, `event-filters.md` (`argFilter`, `returnFilter`, `callerFilter`), `stack-traces.md`, `hook-installation-timing.md` (`targetReady`, `installEarly`, `--delay`), `known-functions.md` (the list of C functions)
  - `set-values.md`: the value that each type takes, pointers, where `set` applies, the risks
- **Decoders,** in `docs/decoders/`:
  - `README.md`: the guide, which decoder a value gets and why, how to choose one
  - `named-decoders.md`: what each named decoder does. `settings.md`: what each decoder setting does
  - `<java|native|objc|swift>.md`: what is special about the values of a language, for the author of a hook file, with a few known types as examples. The registry has all of them
- **Running frooky:** `cli.md` (options, keys, watch mode, `-l` scripts, runtimes), `output.md` (fields of the events, formats), `android.md` and `ios.md` (setups, limits), `security.md` (what frooky trusts), `frida-users.md` (Frida's calls and their hook-file equivalents)
- **`docs/app-stability.md`:** low-level and blocked functions, crashes, apps that end themselves.
- **`docs/best-practices.md`:** all rules for a good hook file, and how much time each one saves. For AI agents also `skills/frooky/SKILL.md`: change both.
- **`docs/performance.md`:** every measured time, and the measured devices.
- **`docs/under-the-hood/`:** how and why it works. `README.md` (startup, life of a hook, filters, `set`), `decoders.md`, `events.md`, `runtime.md` (scripts, runtimes, compiled C, detaching), and one page per kind of hook.
- **`docs/develop.md`:** building, testing, writing a decoder, scripts.
- **`docs/archive/`:** the measurements of the Swift ABI from before `frida-swift-bridge` 4, with which the `update-swift-abi` skill compares new ones. Nobody updates them.

Don't add a page for "more" or "additional" things. A new page needs a topic of its own and a row in `docs/README.md`.

**The README is the first page that people read,** so review every change to it carefully. It gets the idea across: no options such as `-v`, settings or special cases outside of the commands in Usage, as readers can look them up. Short code examples such as `- doFinal` stay, as they show the idea. Keep its order, and add a link instead of a detail. Every command in it works as it is written.

## Structure of a page

1. **One or two sentences** that say what the page covers.
2. **The table of contents,** for four or more `##` headings: the lines `<!-- TOC -->` and `<!-- /TOC -->`, which `check_docs.py --fix` fills.
3. **The common case first,** with a short example. Then a table of the options, then details, limits and pitfalls. Say what to do before why.
4. **A link to the example file,** and to Under the Hood for the reasons.

**Under the Hood is optional reading** for a curious developer. Whoever uses frooky must find everything on the other pages: what works, limits, side effects, missing events and what to do about them. Explain the concept there, with an example and the reason, and don't retell the code: no copied code, no walk through functions and variables. A line `**Sources:**` at the end of a chapter links the files. A new page starts with the same note as the others. Names of internal classes only belong there.

## Style

- **Short:** one idea per sentence. Split or cut a paragraph or bullet of more than about 60 words. If you add a paragraph, look for one to remove.
- **Table** for things with the same attributes, **list** for independent facts with the key point in bold first, **text** for an argument or a single item.
- **Few list items, each of them worth reading:** about two to five outside Under the Hood. Before you add one, check whether it fits into an existing one. Leave out what is obvious, what the example or table above shows, and what another page says. A rare case that only needs an explanation belongs into Under the Hood.
- **Neutral and technical,** in plain English. Not allowed:
  - business language: "vision", "baseline", "leverage". Say what somebody does with it, with an example
  - marketing and praise, of frooky or of Frida: "powerful", "simply", "seamless", numbers of tests and features to impress
  - slogans and contrasts for effect ("easy to start, deep when needed"), idioms, rhetorical questions, "we". "You" is fine
  - sentences that only introduce the next one: delete a sentence if no fact is lost
  - blaming other tools ("Frida pitfalls"): describe the situation ("classes that load later")
- **No measured times outside `docs/performance.md`** and the table of `docs/best-practices.md`, also not in Under the Hood, as nobody measures them again. Say what takes longer and why, and link to the page.
- **Correct:** check each statement against the code or a run, and describe only the current behavior. Say it if something isn't tested. Copy output from a real run.
- **Versions, limits and timings** have one home, and other pages link there.
- **In line with the design goals:** frooky observes. It isn't presented as a tool to bypass protections, to deobfuscate or to judge what it records (no findings, no severity). A goal is worded as a goal ("should"), an idea for the future as an idea, and nothing compares frooky with other tools. A new use case goes into the table of `docs/design-goals.md`, not into the README.

## Formatting

- **Name:** frooky in lowercase in text, also at the start of a sentence and in titles. `frooky` as code only for the command. The CLI prints "Frooky" in its header: show it as printed.
- **Swift** is "(preview)" in titles and tables. Only the README and `hook-declaration.md` explain why.
- **Status in tables:** ✅ works, ⚠️ works with limits, ❌ doesn't work or isn't allowed, `-` doesn't apply. More symbols need a legend. Units are in the header row.
- **Callouts** (`> [!NOTE]`, `> [!IMPORTANT]`, `> [!WARNING]`) rarely, and none in a row. A page about writing hooks has one `> [!TIP]` above its table of contents that links to the chapter of `docs/best-practices.md` that fits.
- **Code blocks** have a language of `MD040` in `.markdownlint.json`: `bash` for commands, `text` for output, `typescript`, not `ts`.
- **JSON** on several lines from about 100 characters, as GitHub cuts longer ones. Short lines that a reader compares can stay below each other.
- **YAML:** an empty line between top-level keys and between hook collections, and `[int, fd]` without spaces inside the brackets.
- **Links** are relative and start with `./` or `../`. In YAML comments, write the path from the repository root, and in `skills/frooky/` the full URL on GitHub. The text of a link to an example is only its file name, e.g. `03_arg_filter.yaml`. For several platforms, one line "Examples:" has a link for each.
- **No em dashes.**

## Examples

These rules hold for `docs/examples/`, the YAML in the pages of `docs/`, and the skill for users.

- **Declare a function or a method exactly as its specification does:** the same types, also `const`, in the same order, e.g. `const struct sockaddr *addr` of `connect(2)` and not a `void *`. For a function of a target app, its source is the specification. The last parameters can be left out. If frooky doesn't know a type name of a specification, add it to the registry of the platform.
- **A decoder in an example is needed.** frooky should decode as much as possible from an official declaration alone ([design goals](../../../docs/design-goals.md#use-the-standards-of-the-platform)), so take a function whose type doesn't say enough, e.g. the `const void *` of `sqlite3_bind_text16` for `utf16`.
- **A decoder fits every value of the hooked function,** not only the one that the target app passes: no decoder for a certificate on a function that decodes any base64 text.
- **Public APIs of the platform,** e.g. `java.io.File`, which readers know, called by the target app so that there are events. A class or method of a target app only shows how values of a type are decoded, or what no platform API shows, e.g. an own class loader.
- **To explain a concept, show all its cases with one method,** e.g. `save()` as an implementation, inherited and in an interface: in a class diagram, and in a table of which call gives which event. Invented classes have the names of a real app, e.g. `TokenStore`, not `Foo` or `Car`.
- **Quotes in YAML only where YAML needs them:** `[const char *, path]` and `[NSString *, name]`, but `"byte[]"`, `"char *const []"`, `"String?"`, `"-setObject:forKey:"` and a value that starts with `*`, e.g. `"*_MODE"`.

For the files in `docs/examples/<platform>/<kind>/<topic>/`:

- **Every hook-file feature has an example,** with a `# Docs:` link to the upstream API. Only `metadata` has none, as `docs/hook-files.md` shows it.
- **It runs against a target app and documents its events** in `# Expected` comments from a real run, also on iOS. If the app doesn't call the API yet, add a method (`target-apps` skill). After a change to a native app, update the `offset:` hooks (`update-native-offsets` skill).
- **Never mention the setup of the author** ("on this Mac"): name only the platform, e.g. `(iOS device)` or `(iOS Simulator)`.
- **Tests never read an example,** except `test_examples.py`, which checks that its hooks are found.

## After a change

1. **Renamed or moved a heading or page?** Search the whole repository for the old name: `git grep -n "<page>\|<anchor>"`. Examples, skills, code comments and the JSON schema refer to the docs.
2. **Changed behavior?** Update every page that states it, also `docs/under-the-hood/`, and the `# Expected` comments. Record all changed examples in one run per app (`device-testing` skill, "Run many hook files at once").
3. **New option, setting or page?** Add it to the tables in `docs/cli.md`, `docs/hook-files.md` or `docs/README.md`.
4. **Check,** as CI does:

   ```bash
   uv run python .agents/skills/write-docs/check_docs.py --fix      # writes the tables of contents
   (cd frooky/agent && npx prettier --write ../../docs/<page>.md)   # paths are relative to frooky/agent
   uv run scripts/format_and_lint.py prettier markdownlint docs     # formatting, lint, links, anchors, tables of contents
   uv run pytest tests/host/unit/test_docs.py                       # YAML blocks, and the tables against the schemas and the code
   ```

   Every `yaml` block has to be a hook file or a part of one. Write a placeholder as `<method name>` or `<settings>`, and leave out constants with `, ...`. Something else belongs into `OTHER_YAML` of the test, and a new language of code blocks into `LANGUAGES`. The test knows the column headers of the settings and decoder tables: change them in both places.
