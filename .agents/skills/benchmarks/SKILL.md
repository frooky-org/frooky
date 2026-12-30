---
name: benchmarks
description: Use when running a frooky benchmark or stress run (scripts/benchmark.py), when changing these scripts or their cases in frooky/agent/scripts/benchmarks/, or when changing the measured numbers, tables or charts of docs/performance.md and docs/best-practices.md.
---

# Benchmarks and the performance page

What each benchmark measures is in `docs/develop.md#benchmarks`. Show results in a reply, commit message or release notes in the style of the `write-messages` skill ("Benchmark tables").

**frooky itself shows no times to its users,** e.g. of decoding or of the installation in the hook statistics: how fast it is, is the task of its developers. Measure it with these scripts.

## Before a run

- **Ask first.** A run needs its devices and its machine alone, some for many minutes, and the user may be using them. Say which devices it takes and for how long.
- **Nothing else on that machine or device** while it runs, or the numbers are wrong: no tests, builds or other benchmarks.
- **All devices** (`-a`), not only the local emulator. Report each device that wasn't reachable.
- **Before and after** a change come from the same script, options and devices, one after the other. Benchmarks are the exception to "Run in Parallel" in `AGENTS.md`: only run them at the same time on different physical devices, e.g. on two phones, and run nothing else there. Emulators and simulators share the CPU of their computer, so run those of one computer one after the other. Compare only the times of one device. `benchmark.py compare` does this for the last release and the working tree: measure what it calls slower or unclear again before you look for a cause.

## Commands

`docs/develop.md#benchmarks` lists what each command measures, its options, and after which change to run it.

```bash
uv run scripts/benchmark.py hooks -a                   # also: install, load
uv run scripts/benchmark.py compare -a                 # the last release and the working tree, once per release
uv run scripts/benchmark.py load --host-only           # only how fast the host writes events
uv run scripts/benchmark.py load --stress -a
uv run scripts/benchmark.py stress -a --platform android
uv run scripts/benchmark.py tables --measure results   # run the benchmarks of the page on all devices, and write the numbers whenever a device is done
uv run scripts/benchmark.py tables results/*.json      # only write the numbers of these files
```

## Where the code is

1. `frooky/agent/scripts/benchmarks/*.ts`: the cases, which run inside the target app.
2. `scripts/benchmark.py` with `scripts/benchmark_lib/_benchmark.py`: one worker per device, print Markdown tables, `-o <file>` writes JSON.
3. `scripts/benchmark.py tables`: writes the numbers into the pages, from `_performance_rows.py` (rows of the tables and charts, and their cases), `_performance_sentences.py` (numbers in the text) and `_performance_charts.py` (charts).

## Filling the performance page

`benchmark.py tables --measure <folder>` runs all benchmarks of the pages at the same time, and writes the numbers whenever a device is done. Every benchmark waits until the machine of its device is free (`alone_on()`), so no machine waits for another one.

- **What it writes:** the numbers in the tables and the text, the charts, the number of runs, the versions, and the systems of the devices. Everything else stays, also the numbers of a device that wasn't measured. A failed case shows `…`.
- **If a page and the scripts don't fit together,** it says so and leaves the page as it is.
- **The folder** gets one JSON file per benchmark, and a file that exists isn't measured again. Use a new folder for new measurements, or `--only hooks install` to measure these again.
- **Only some devices:** run the single benchmark with `-d <id> --documented -o <file>`, and pass the files: `benchmark.py tables results/*.json <file>`. If two files have the same case of a device, the last one counts.
- **Check by hand** the text that explains or compares numbers, and the devices and processors at the top of the page.

## Rules for the performance page

- **The page comes first.** `docs/performance.md` decides which cases, row names, sections and cell formats exist, and the scripts follow it. Settle a change to the page with the user before changing a script; a value that isn't measured yet is `…`.
- **Say what frooky does,** with the function of Frida that it calls, and not what Frida does inside.
- **The same test for every kind of hook,** e.g. 10 hooks in each of 10 libraries, classes or types, so that the charts can be compared.
- **No measured number is written by hand,** also not in the table of `docs/best-practices.md`: the generator writes them, so that a new run updates every one.
- **A table with rows of several platforms keeps all devices,** with `-` where a case doesn't exist. Don't split it into one table per platform: that is harder to compare.
- **A table about one platform** (e.g. "Java hook", "Swift hook") has only the columns of its devices. Remove a column that is `-` in every row.
- **The unit** is in the header row, one unit per column.
- **Below each table, one short `<sub>` footnote:** the statistic and the number of runs, which the generator fills in, and what `-` means if the table has one. Devices, hardware and the method belong at the top of the page or above the table.
- **Notes instead of lists around a chart:** what explains one row is a numbered note (`¹`) below its chart, with the number at the end of the row's name in `_performance_rows.py`. What holds for all charts is a short paragraph above the first one, also the number of runs, once per chapter. No bullet points before or after the charts.
- **No comparison of hook installation with a plain Frida script.** The result depends on which Frida functions that script uses, and the two don't do the same work. The charts show frooky's own steps.
