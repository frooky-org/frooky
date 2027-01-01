---
name: maintenance
description: Use when asked for maintenance, housekeeping, a clean-up, an audit or a health check of frooky, or to check the repository before a release. Searches for bugs, outdated docs and blind spots in one or several areas, and reports them. Changes nothing before the developer has decided what to do about each finding.
---

# Maintenance

A maintenance pass finds what the checks and tests don't: bugs nobody reported, docs that no longer fit, tests that can't fail, and what gets worse slowly.

> [!IMPORTANT]
> **Change nothing without asking.** Search, report, and wait. The developer decides for each finding whether it is fixed, how, and when. This applies to the smallest typo too, and to every new idea on the way. "Go on" to a question about one finding isn't an OK for the others.

## 1. Agree on the scope

Ask what the pass is for, unless the request says it:

- **Which areas,** from the table below. One or two are better than all: a change to 290 files is hard to review.
- **Which devices** may be used, and whether benchmarks may run. They need the devices and their computer alone (`benchmarks` skill).
- **Before a release?** Then also do [the checks of a release](#6-before-a-release).

## 2. Search, without changing anything

Run the checks and the tests once first, and write down what fails already. Then go through the area with its questions:

| Area            | Questions                                                                                                                                                                                                                             |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent, per kind | Can a hook crash the app, change what the app gets, or miss a call without a word? NUL characters and half surrogate pairs, exceptions, inherited, generated and overloaded methods, arrays after a call, several hooks on one method |
| Decoders        | Do they run code of the app that they must not (`frooky/agent/AGENTS.md`, "Decisions")? Large, nested, cyclic and unreadable values, 64-bit numbers                                                                                   |
| Filters         | Does each one keep and drop exactly the right calls, also if the call throws or a value is missing? That a filter finds nothing after `maxLength`, `maxItems` or `maxDepth` is intended: the limits come first                        |
| Stopping        | Ctrl+C once and twice, SIGTERM, `q`, a crash, a blocked call, a device that doesn't answer: is the app left without hooks, and is the output complete?                                                                                |
| Host            | Wrong hook files and their messages, a full disk, a closed pipe, a run in the background, options that contradict each other                                                                                                          |
| Workarounds     | Is each one still needed with the current version of Frida and the bridges? Is a new one in the right file, with its cause?                                                                                                           |
| Docs, examples  | Is every statement, default and link true? Do the recorded events of the examples fit their comments?                                                                                                                                 |
| Tests           | Which test still passes if you take the code out that it is for? Which one fails now and then? Which behavior has none?                                                                                                               |
| Scripts, CI     | Does a script say "ok" although a step failed? Does it use the device that was chosen? Only read the workflows, they run on GitHub                                                                                                    |
| Security        | What can a hostile app, hook file or device make frooky do? What leaks into logs, files and the process list?                                                                                                                         |
| Performance     | What runs on every call? Measure before and after, never estimate a gain as a fact                                                                                                                                                    |

- **A finding needs evidence:** a run that shows it, or the exact lines with a concrete input and the wrong result. Say which of the two it is. A suspicion without evidence is listed as one.
- **Try things in a copy** outside of the repository, never in the working tree.
- **A test that fails only sometimes is a finding.** Find out what happens before you run it again: it can be a real bug.
- **Settled decisions** in the `AGENTS.md` files aren't findings.

## 3. Report, and wait

Show one list, sorted by impact, and nothing is changed until the developer has answered:

| #   | Finding            | Impact            | Effort                  | Evidence          | Proposal                                   |
| --- | ------------------ | ----------------- | ----------------------- | ----------------- | ------------------------------------------ |
| 1   | One plain sentence | high, medium, low | simple, medium, complex | run, code or idea | The fix in one sentence, with its downside |

- **Bugs first,** then suggestions: refactoring, features, changes to the hook-file format, the CLI or the output, new tools. Mark what breaks something for users.
- **Recommend,** don't only list: what you would do now, later, or not at all.
- End with the question which numbers to implement.

## 4. Implement what was approved

Only the approved numbers, one after the other or in small groups that belong together:

1. **Reproduce the bug,** and write a test that fails because of it.
2. **Fix the cause,** and look for the same mistake elsewhere. If it is there too, ask, unless it is the same fix.
3. **Take the fix out once** and check that the test fails without it.
4. **If the fix gets larger than you said,** changes a public format, or needs a decision, stop and ask.
5. Something new that you notice goes on the list, not into the code.

## 5. Let someone else try to refute it

A fix brings new bugs, also a careful one. Give the diff, not your reasoning, to a reviewer who hasn't seen the work, e.g. a new session, with the task to refute it: is the problem solved on every platform, does stopping still work, which test fails without the fix, what happens at the edges? Problems in the approved fixes belong to these fixes: correct them and say so. Everything else goes on the list.

Then run the suites that the root `AGENTS.md` ("Testing Guide") asks for.

## 6. Before a release

| What                                                                    | How                                                    |
| ----------------------------------------------------------------------- | ------------------------------------------------------ |
| All agent tests on all devices                                          | `uv run scripts/devices.py test-agent -a --full`       |
| The same in a debuggable Android app                                    | `uv run scripts/devices.py test-agent -a --debuggable` |
| The events of all examples, against their comments and the last release | `uv run scripts/record_examples.py -a --compare`       |
| The speed, against the last release                                     | `uv run scripts/benchmark.py compare -a`               |
| Long sessions: memory, and changes with `--watch`                       | `uv run scripts/stability.py session -m 10`, `watch`   |
| The header of the README, the versions, the release notes               | root `AGENTS.md`, `write-messages` skill               |

**A new version of Android,** also a minor one such as API 36.1, or a preview: set up an emulator with it, and run the agent tests, the examples and the integration tests there before you call it supported. A changed ART can break a documented function that no check of frooky looks at. Then add its build of ART to [Tested Versions of ART](../../../docs/android.md#tested-versions-of-art).

They report. What to do about a difference is again a decision of the developer.

## Working safely

- **Limit every experiment** in time and memory (`timeout`, `ulimit -v`): a loop that never ends can take down the whole computer.
- **One run per device,** and nothing else while a benchmark runs (`device-testing` skill).
- Only stop processes and delete files that you created.
- For a longer pass, keep the list with the state of each number in a file outside of the repository, so that the work can go on after a break.

## At the end

Say in plain words: what was found, what was approved and changed, which tests ran on which devices with their results, what wasn't tested, what changes for users, and what is still open on the list. Then offer a commit message (`write-messages` skill).
