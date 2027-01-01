---
name: write-messages
description: Use when the user asks for a commit message or for the release notes of a frooky version, or when showing benchmark results anywhere (a reply, a commit message, release notes, docs).
---

# Commit and release messages, benchmark tables

## Commit messages

Print the message only; never run `git commit` yourself.

- **Only the changes since the last commit:** check `git --no-pager log`, `git --no-pager diff HEAD` and the untracked files first, as the user may have committed earlier parts meanwhile.
- **Subject** (up to 72 characters, no period): `<type>(<scope>): <imperative lowercase summary>`, or `<type>: <summary>` for the whole repository. Types: `feat`, `fix`, `perf`, `refactor`, `test`, `docs`, `ci`, `chore`. Scopes: `agent`, `host`, `android`, `ios`, `scripts`.
- **Body,** wrapped at about 72 columns: a paragraph that says _why_, meaning the root cause or the reason that stays out of the code comments. For several parts, then `- <Imperative change>` bullets without a period.
- **No `Co-Authored-By:`** or other attribution to an AI model or tool, also not when a tool's own instructions ask for one.

## Release notes

For users of frooky, as a GitHub release: `# vX.Y.Z`, then these sections in this order:

- `## New`: new features.
- `## Changes`: changed behavior or requirements, e.g. a new dependency pin or another default.
- `## Fixes`: bug fixes that change nothing else for users.
- `## Internal`: what users don't notice, e.g. CI, tests, refactoring, tooling.

### Versions

Name the part of the version that the changes need. The maintainer sets it with a git tag and publishes: don't create tags or edit version numbers, except the one in the header of the README.

- **PATCH:** only bug fixes.
- **MINOR:** a new feature that breaks nothing: a CLI option, a hook-file field, a decoder, a field in the output events.
- **MAJOR:** a breaking change to the hook-file format, the CLI or the output events. The notes say what breaks. While the version is `0.x`, it bumps MINOR instead: `1.0.0` is released on purpose, together with frida-test.

### Previews

Each step is a GitHub release with notes. The publish workflow only accepts tags like `v0.14.0b1` and `v0.14.0rc1`, not `v0.14.0-rc1`.

1. **Beta** (`b1`, ...) while features and formats still change. Its notes say what changed since the last preview.
2. **Release candidate** (`rc1`, ...) once the maintainer is confident that this will be released. Only bug fixes follow. Something breaking that is needed after all goes into the next one (`rc2`). A beta can't follow, as its version would be older. Projects that use frooky try it, and what they find is fixed first.
3. **The version itself** (`v0.14.0`), with the merge into `main`. Its notes combine those of all previews: what changed since the last released version. A breaking change after it needs the next minor version, e.g. `v0.15.0b1`.

## Benchmark tables

Every benchmark result has this one style, in replies, commit messages, release notes and docs. `benchmark.py compare` writes such tables. An example with invented numbers:

```markdown
Time per hooked call in µs, before and now:

#### Android 16 emulators

| Hook                            | ARM64, before (µs) | Now (µs) |        Gain | x86_64, before (µs) | Now (µs) |     Gain |
| ------------------------------- | -----------------: | -------: | ----------: | ------------------: | -------: | -------: |
| Native: `int`                   |               11.8 |     10.0 |        1.2× |                 7.5 |      7.2 |     same |
| Native: text of 1000 bytes      |              294.3 |     48.8 |    **6.0×** |               176.1 |     35.2 | **5.0×** |
| Java: `javaStackTrace`          |              747.2 |    275.4 |    **2.7×** |               396.0 |    154.3 | **2.6×** |
| Java: `HashMap` of 100 strings  |              612.5 |    734.9 | 1.2× slower |               431.7 |    440.2 |     same |
| Java: `Bundle` with an array    |                  - |     92.4 |           - |                   - |     58.1 |        - |

"Same" is a difference of up to about 7%, which is normal between two runs. The `Bundle` has no time before, as its array was missing in the event.

Measured with `scripts/benchmark.py hooks`: the median of 5 rounds of calls in a loop on one thread, with QuickJS and Frida 17.32.3.
```

- **One table per platform,** with three columns per device: `<device>, before (<unit>)`, `Now (<unit>)`, `Gain`. A commit message has no headings: name the platform in the line above the table.
- **The unit** is in the header, never in the cells.
- **Gain** is before divided by now: `1.2×`, `19×`, bold from `1.5×`, `same` up to about 7%, and `1.2× slower` for a loss, which is never left out. In % only for sizes (`-57%`).
- **Numbers** of one table all have the same number of decimals, so that the decimal points are below each other: 2 if many values are below 10, 1 if many are below 100, else none. With 2 decimals, smaller values are `<0.01`. No thousands separator.
- **Rows** are named for users, `<kind>: <what>` with code in backticks (``Java: `HashMap` of 100 strings``), not by the benchmark case, and grouped by kind.
- **Without a comparison** (a new case, or wrong output before), the gain is `-`, with the reason below the table.
- **Below the table:** what "same" and any unclear row mean, then the script, rounds, JavaScript runtime, Frida version and devices.
- **Before and now** come from the same script, options and devices, one after the other.
- **In release notes,** sum up the biggest gains in a few bullets above the tables.
