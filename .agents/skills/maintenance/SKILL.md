---
name: maintenance
description: Use when asked for maintenance, housekeeping, a clean-up, an audit or a health check of frooky, or to check the repository before a release. Searches for bugs, outdated docs and blind spots, reports them, and changes nothing before the developer has decided about each finding.
---

# Maintenance

A pass finds what the checks and tests don't: bugs nobody reported, docs that no longer fit, tests that can't fail, and what gets worse slowly.

> [!IMPORTANT]
> **Change nothing without asking.** Search, report, and wait. The developer decides for each finding whether, how and when it is fixed, also for the smallest typo and every new idea on the way. "Go on" to a question about one finding isn't an OK for the others.

## 1. Agree on the scope

Ask what the request doesn't say:

- **Which areas** of the list below. One or two are better than all: a change to 290 files is hard to review.
- **Which devices** may be used, and whether benchmarks may run, which need the devices and their computer alone.
- **Before a release?** Then also do [its checks](#6-before-a-release).

## 2. Search

Run the checks and the tests once first, and write down what fails already. Then go through the area:

- **Agent, per kind of hook:** can a hook crash the app, change what it gets, or miss a call without a word? NUL characters and half surrogate pairs, exceptions, inherited, generated and overloaded methods, arrays after a call, several hooks on one method.
- **Decoders:** do they run code of the app that they must not (`frooky/agent/AGENTS.md`, "Decisions")? Large, nested, cyclic and unreadable values, 64-bit numbers.
- **Filters:** does each one keep and drop exactly the right calls, also if the call throws or a value is missing? That a filter finds nothing after `maxLength`, `maxItems` or `maxDepth` is intended.
- **Stopping:** Ctrl+C once and twice, SIGTERM, `q`, a crash, a blocked call, a device that doesn't answer. Is the app left without hooks, and is the output complete?
- **Host:** wrong hook files and their messages, a full disk, a closed pipe, a run in the background, options that contradict each other.
- **Workarounds:** is each one still needed with the current Frida and bridges? Is a new one in the right file, with its cause?
- **Docs, examples:** is every statement, default and link true? Do the recorded events fit the comments?
- **Tests:** which one still passes without the code that it is for? Which one fails now and then? Which behavior has none?
- **Scripts, CI:** does a script say "ok" although a step failed? Does it use the chosen device? Only read the workflows, they run on GitHub.
- **Security:** what can a hostile app, hook file or device make frooky do? What leaks into logs, files and the process list?
- **Performance:** what runs on every call? Measure before and after, never estimate a gain as a fact.

Rules:

- **A finding needs evidence:** a run that shows it, or the exact lines with an input and the wrong result. Say which. List a suspicion as one.
- **Try things in a copy** outside of the repository.
- **A test that fails only sometimes is a finding.** Find out what happens before you run it again.
- **Settled decisions** in the `AGENTS.md` files aren't findings.

## 3. Report, and wait

One list, sorted by impact, bugs before suggestions. Mark what breaks something for users:

| #   | Finding            | Impact            | Effort                  | Evidence          | Proposal                                   |
| --- | ------------------ | ----------------- | ----------------------- | ----------------- | ------------------------------------------ |
| 1   | One plain sentence | high, medium, low | simple, medium, complex | run, code or idea | The fix in one sentence, with its downside |

**Recommend** what you would do now, later, or not at all, and end with the question which numbers to implement.

## 4. Implement what was approved

Only the approved numbers, in small groups that belong together:

1. **Reproduce the bug,** and write a test that fails because of it.
2. **Fix the cause,** and look for the same mistake elsewhere. Ask before you fix it there, unless it is the same fix.
3. **Take the fix out once** and check that the test fails.
4. **Stop and ask** if the fix gets larger than you said, changes a public format, or needs a decision.
5. Something new that you notice goes on the list, not into the code.

## 5. Let someone else try to refute it

Give the diff, not your reasoning, to a reviewer who hasn't seen the work, e.g. a new session, with the task to refute it: is the problem solved on every platform, does stopping still work, which test fails without the fix, what happens at the edges? Correct what is wrong in the approved fixes and say so. Everything else goes on the list. Then run the suites of the "Testing Guide" in `AGENTS.md`.

## 6. Before a release

```bash
uv run scripts/devices.py test-agent -a --full          # all agent tests on all devices
uv run scripts/devices.py test-agent -a --debuggable    # the same in a debuggable Android app
uv run scripts/record_examples.py -a --compare          # the events of all examples, against their comments and the last release
uv run scripts/benchmark.py compare -a                  # the speed, against the last release
uv run scripts/stability.py session -a -m 10            # long sessions; `all -a` runs every stability test
```

Also check the header of the README, the versions and the release notes (`AGENTS.md`, `write-messages` skill). What to do about a difference is again a decision of the developer.

**A new version of Android,** also a minor one such as API 36.1, or a preview: run the agent tests, the examples and the integration tests on an emulator with it before you call it supported, as a changed ART can break a documented function that no check of frooky looks at. Then add its build of ART to [Tested Versions of ART](../../../docs/android.md#tested-versions-of-art).

## Working safely

- **Limit every experiment** in time and memory (`timeout`, `ulimit -v`): a loop that never ends can take down the computer.
- **Only stop processes and delete files that you created.**
- **For a longer pass,** keep the list with the state of each number in a file outside of the repository.

## At the end

Say in plain words what was found, approved and changed, which tests ran on which devices with their results, what wasn't tested, what changes for users, and what is still open. Then offer a commit message (`write-messages` skill).
