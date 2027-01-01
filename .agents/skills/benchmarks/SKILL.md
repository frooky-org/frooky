---
name: benchmarks
description: Use when running a frooky benchmark (scripts/benchmark.py), or when changing these scripts, their cases in frooky/agent/scripts/benchmarks/, or the measured numbers, tables and charts of docs/performance.md and docs/best-practices.md.
---

# Benchmarks and the performance page

What each command measures, its options and when to run it: [Benchmarks](../../../docs/develop.md#benchmarks). How to show results: `write-messages` skill ("Benchmark tables"). Whether frooky stays stable: `stability-tests` skill.

## Before a run

- **Ask first,** and say which devices it takes and for how long: a run needs its devices and their computer alone. No tests, builds or other benchmarks there, or the numbers are wrong.
- **Only the devices of `docs/performance.md`,** one for each of its columns, and not only the local emulator. Report each one that wasn't reachable.
- **Before and after** a change come from the same script, options and devices, one after the other. Compare only the times of one device.
- **At the same time** only on devices that share no computer, e.g. two phones. Emulators and simulators of one computer run one after the other.
- **What `benchmark.py compare` calls slower or unclear,** measure again before you look for a cause.

## Commands

```bash
uv run scripts/benchmark.py hooks -d <id>              # also: install, load
uv run scripts/benchmark.py compare -d <id> -d <id>    # the last release and the working tree, once per release
uv run scripts/benchmark.py load --host-only           # only how fast the host writes events
uv run scripts/benchmark.py tables --measure results   # run the benchmarks of the page on its devices, and write the numbers
uv run scripts/benchmark.py tables --measure results --stability   # then also all stability tests, on each computer once its benchmarks are done
uv run scripts/benchmark.py tables results/*.json      # only write the numbers of these files
```

`tables --measure <folder>` measures on all computers at the same time, and each benchmark waits until its own is free:

- **It writes** the numbers in tables, text and charts, the number of runs, the versions and the systems, whenever a device is done. Everything else stays, also the numbers of a device that wasn't measured. A failed case shows `…`. If a page and the scripts don't fit together, it says so and leaves the page as it is.
- **The folder** gets one JSON file per benchmark, and one that exists isn't measured again. Use a new folder for new measurements, or `--only hooks install`.
- **Only some devices:** `-d <id>` for each, and a new folder. To fill the page from several folders, pass their files: of two with the same case and device, the last one counts.
- **Check by hand** the text that explains or compares numbers, and the devices and processors at the top of the page.

## Where the code is

- `frooky/agent/scripts/benchmarks/*.ts`: the cases, which run inside the target app
- `scripts/benchmark_lib/`: one module per command, `_benchmark.py` (one worker per device, `-o <file>` writes JSON), `_performance_rows.py` (rows of the tables and charts, and their cases), `_performance_sentences.py` (numbers in the text), `_performance_charts.py`

## Rules for the performance page

- **The page comes first:** it decides which cases, names, sections and formats exist, and the scripts follow. Settle a change to it with the user before you change a script. A value that isn't measured yet is `…`.
- **The scripts only measure what the pages show:** each case, measurement and option of `benchmark.py` has a row, a sentence or a column there. For something else, e.g. to find a cause, write a script in a temporary folder. Whether something works is checked by the stability tests.
- **frooky itself shows no times to its users,** e.g. of decoding or installing: how fast it is, is the task of its developers.
- **No measured number is written by hand,** also not in `docs/best-practices.md`.
- **Say what frooky does,** with the function of Frida that it calls, and not what Frida does inside. Don't compare the installation with a plain Frida script: the two don't do the same work.
- **The same test for every kind of hook,** e.g. 10 hooks in each of 10 libraries, classes or types, so that the charts can be compared.
- **A table with rows of several platforms keeps all devices,** with `-` where a case doesn't exist. One about a single platform has only the columns of its devices.
- **The unit** is in the header row, one per column.
- **Below each table, one short `<sub>` footnote:** the statistic, the number of runs, and what `-` means. Devices, hardware and the method belong at the top of the page or above the table.
- **No lists around a chart:** what explains one row is a numbered note (`¹`) below it, with the number at the end of the row's name in `_performance_rows.py`. What holds for all charts is a short paragraph above the first one, with the number of runs once per chapter.
