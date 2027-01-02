"""Fill the numbers of the performance pages in docs/ from the -o files of the benchmark scripts, or run them all first (docs/develop.md)."""

from __future__ import annotations

import argparse
import json
import re
import statistics
import subprocess
import sys
import time
from collections import defaultdict
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from datetime import date
from itertools import zip_longest
from pathlib import Path
from typing import Any

from device_lib._device import AGENT_DIR, ROOT

from benchmark_lib._performance_charts import CHARTS, IOS, Chart, draw_chart, read_totals
from benchmark_lib._performance_rows import BANDWIDTH, DROPPED_CALLS, END_TO_END, EXAMPLE_DEVICE, EXAMPLES, INSTALLATION, INSTALLATION_CASES, INSTALLATION_STEPS, WILDCARDS, Rows
from benchmark_lib._performance_sentences import Data, Sentence, sentences
from benchmark_lib.hooks import problem_of
from benchmark_lib.load import rate

PAGES = (ROOT / "docs" / "performance.md", ROOT / "docs" / "best-practices.md")
# The pages are filled as one text, as each table, chart and sentence is on only one of them.
PAGE_BREAK = "\n\f\n"
ARCHITECTURES = {"x64": "x86_64", "arm64": "ARM64"}
# The files of --measure and the commands that write them, in the order in which they run.
BENCHMARKS = {
    "hooks": ["hooks", "--rounds", "5"],
    "install": ["install", "--rounds", "5"],
    "load": ["load", "--rounds", "3", "--duration-ms", "5000"],
}
NS_PER = {"µs": 1e3, "ms": 1e6}
NOT_MEASURED = "…"
NO_CASE = "-"
SEPARATOR = " / "
# As wide as a digit in most fonts, and Markdown keeps it.
FIGURE_SPACE = "\u2007"
BOLD_FROM = 1.5
MULTIPLICATION_SIGN = "\N{MULTIPLICATION SIGN}"
RUNS = re.compile(r"(medians of|in all) (?:…|\d+(?: to \d+)?)(?= runs)")
FILE_CHECK_SECONDS = 2


class PageError(Exception):
    """The page and the scripts don't fit together."""


@dataclass
class Device:
    column: str
    environment: dict[str, Any]


def number(value: float, decimals: int) -> str:
    smallest = 10**-decimals
    return f"<{smallest}" if decimals and 0 <= value < smallest else f"{value:.{decimals}f}"


def gain_text(factor: float, suffix: str = "") -> str:
    text = f"{factor:.{0 if factor >= 10 else 1}f}{MULTIPLICATION_SIGN}{suffix}"
    return f"**{text}**" if round(factor, 1) >= BOLD_FROM else text


def kind_of(report: dict[str, Any]) -> str:
    keys = {key for result in report["results"] for key in result}
    for key, kind in (("installNs", "install"), ("runs", "load"), ("eventsPerSecond", "host")):
        if key in keys:
            return kind
    if "environment" in report:
        return "hooks"
    raise PageError(f"unknown results of {report['device']}")


def read_results(files: Iterable[Path]) -> tuple[dict[str, Data], dict[str, Device]]:
    data: dict[str, Data] = defaultdict(lambda: defaultdict(lambda: defaultdict(dict)))
    titles: dict[str, str] = {}
    environments: dict[str, dict[str, Any]] = defaultdict(dict)
    for file in files:
        for report in json.loads(file.read_text(encoding="utf-8")):
            device_id = report["device"].split()[0]
            kind = kind_of(report)
            if kind != "host":
                titles[device_id] = report["device"]
            environments[device_id].update(report.get("environment", {}))
            for result in report["results"]:
                case = data[kind][device_id][result["name"]]
                # The case can have failed in an earlier file.
                case.pop("error", None)
                case.update(result)
    for cases in data["hooks"].values():
        stack_rows(cases)
    return data, {device_id: device_of(title, environments[device_id]) for device_id, title in titles.items()}


def stack_rows(cases: dict[str, dict[str, Any]]) -> None:
    """The time up to each row of a chart: the sum of what the rows add, each compared with the row above it in the same round."""
    for rows in END_TO_END.values():
        total = 0.0
        before: list[float] | None = None
        for case in rows.values():
            result = cases.get(case, {})
            if not result or problem_of(result):
                continue
            times = result["wallNs"]
            total += max(0, statistics.median(times if before is None else [time - other for time, other in zip(times, before, strict=True)]))
            result["stackedNs"] = [total]
            before = times


def device_of(title: str, environment: dict[str, Any]) -> Device:
    if "Android" in title:
        api_level = re.search(r"API (\d+)", title)
        if not api_level:
            raise PageError(f"{title} has no API level")
        if "arch" not in environment:
            raise PageError(f"the architecture of {title} is only in the results of `benchmark.py hooks`: add them")
        return Device(f"API {api_level[1]} {ARCHITECTURES[environment['arch']]}", environment)
    return Device("iOS Simulator" if "simulator/" in title else "iPhone", environment)


@dataclass
class Table:
    title: str
    rows: Rows
    data: Data
    # The numbers of one case.
    values: Callable[[dict[str, Any]], Iterable[float]]
    # The same for all numbers of a table, so that the decimal points of a column are below each other.
    decimals: int
    runs: Callable[[dict[str, Any]], int] | None = None

    def cell(self, device_id: str, case: str) -> str:
        result = self.data[device_id].get(case, {})
        problem = problem_of(result) if result else "not measured"
        if problem:
            print(f"No number for '{case}' on {device_id}: {problem}", file=sys.stderr)
            return NOT_MEASURED
        return SEPARATOR.join(number(value, self.decimals) for value in self.values(result))


def bandwidth(result: dict[str, Any]) -> list[float]:
    return [rate(result, "events") / 1e3, rate(result, "bytes") / 1e6]


def page_tables(data: dict[str, Data]) -> list[Table]:
    return [
        Table("Wildcard", WILDCARDS, data["install"], lambda result: [statistics.median(result["totalNs"]) / 1e6], 0, lambda result: len(result["totalNs"])),
        Table("One call", DROPPED_CALLS, data["hooks"], lambda result: [statistics.median(result["wallNs"]) / 1e3], 1, lambda result: len(result["wallNs"])),
        Table("Bandwidth", BANDWIDTH, data["load"], bandwidth, 1, lambda result: len(result["runs"])),
    ]


def cells_of(line: str) -> list[str]:
    return [cell.strip() for cell in line.strip().strip("|").split("|")]


def columns_of(header: str) -> list[str]:
    """The devices of a table, without the units."""
    return [re.sub(r" \(.*\)$", "", cell) for cell in cells_of(header)[1:]]


def align_parts(lines: list[str], start: int, end: int) -> None:
    """Pads the numbers in cells like `1.0 / 10.0`, as aligning a column to the right only aligns the last number of each cell."""
    rows = [cells_of(line.replace(FIGURE_SPACE, "")) for line in lines[start:end]]
    for column in range(1, len(rows[0])):
        widths = [max(map(len, parts)) for parts in zip_longest(*(row[column].split(SEPARATOR) for row in rows), fillvalue="")]
        for row in rows:
            first, *others = row[column].split(SEPARATOR)
            row[column] = SEPARATOR.join([first, *(part.rjust(width, FIGURE_SPACE) for part, width in zip(others, widths[1:], strict=False))])
    lines[start:end] = [f"| {' | '.join(row)} |" for row in rows]


def with_runs(line: str, counts: Iterable[int]) -> str:
    fewest, *more = sorted(counts)
    return RUNS.sub(lambda match: f"{match[1]} {' to '.join(map(str, [fewest, *more[-1:]]))}", line)


def find_table(lines: list[str], title: str) -> tuple[int, int]:
    """The line of its header, and the one after its last row."""
    starts = [index for index, line in enumerate(lines) if line.startswith("|") and cells_of(line)[0] == title]
    if len(starts) != 1:
        raise PageError(f"{len(starts)} tables with the title '{title}' instead of 1")
    return starts[0], lines.index("", starts[0])


def fill_table(text: str, table: Table, devices: dict[str, Device]) -> str:
    """Writes the numbers of the measured devices into the table of the page. It keeps the other cells, and those of cases that a platform doesn't have."""
    lines = text.split("\n")
    header, end = find_table(lines, table.title)
    ids = {devices[device_id].column: device_id for device_id in table.data if device_id in devices}
    columns = [ids.get(column) for column in columns_of(lines[header])]
    unused = dict(table.rows)
    shown: list[dict[str, Any]] = []
    for index in range(header + 2, end):
        label, *cells = cells_of(lines[index])
        if label not in unused:
            raise PageError(f"no benchmark for the row '{label}' of the table '{table.title}': add it to _performance_rows.py")
        case = unused.pop(label)
        for column, device_id in enumerate(columns):
            if device_id and cells[column] != NO_CASE:
                cells[column] = table.cell(device_id, case)
                shown.append(table.data[device_id].get(case, {}))
        lines[index] = f"| {' | '.join([label, *cells])} |"
    align_parts(lines, header + 2, end)
    if unused:
        raise PageError(f"the table '{table.title}' has no row '{next(iter(unused))}'")
    if table.runs and (counts := sorted({table.runs(result) for result in shown if result and not problem_of(result)})):
        lines[end + 1] = with_runs(lines[end + 1], counts)
    return "\n".join(lines)


def fill_examples(text: str, data: Data, devices: dict[str, Device]) -> str:
    """Writes the times before and after following each rule, and the gain, if the device of the table was measured."""
    device_id = next((device_id for device_id in data if devices[device_id].column == EXAMPLE_DEVICE), None)
    if device_id is None:
        return text
    lines = text.split("\n")
    header, end = find_table(lines, "Rule")
    unused = dict(EXAMPLES)
    runs: set[int] = set()
    for index in range(header + 2, end):
        rule, example, *_ = cells_of(lines[index])
        if example not in unused:
            raise PageError(f"no benchmark for the example '{example}': add it to _performance_rows.py")
        times: list[float | None] = []
        for case in unused.pop(example):
            result = data[device_id].get(case, {})
            if problem := problem_of(result) if result else "not measured":
                print(f"No number for '{case}' on {device_id}: {problem}", file=sys.stderr)
                times.append(None)
                continue
            # The same time as in the chart that has this case.
            times.append(statistics.median(result.get("stackedNs", result["wallNs"])) / NS_PER["µs"])
            runs.add(len(result["wallNs"]))
        before, after = times
        cells = [NOT_MEASURED if time is None else number(time, 1) for time in times]
        gain = NOT_MEASURED if before is None or after is None else gain_text(before / after)
        lines[index] = f"| {' | '.join([rule, example, *cells, gain])} |"
    if unused:
        raise PageError(f"the table 'Rule' has no example '{next(iter(unused))}'")
    if runs:
        lines[end + 1] = with_runs(lines[end + 1], runs)
    return "\n".join(lines)


def fill_chart(text: str, chart: Chart, data: Data, devices: dict[str, Device]) -> str:
    """Draws a chart again with the times of the measured devices. The others keep those that the chart shows."""
    lines = text.split("\n")
    start = next((index for index, line in enumerate(lines) if line.startswith(f"{chart.title}, ")), None)
    if start is None:
        raise PageError(f"no chart '{chart.title}'")
    end = lines.index("```", start)
    totals = read_totals(lines[start:end])
    runs: set[int] = set()
    for group in chart.devices:
        for device_id, cases in data.items():
            if (column := devices[device_id].column) not in group:
                continue
            totals[column] = {}
            for label in chart.labels_of(group):
                case = chart.rows[label]
                result = cases.get(case, {})
                if problem := problem_of(result) if result else "not measured":
                    print(f"No number for '{case}' on {device_id}: {problem}", file=sys.stderr)
                    totals[column][label] = None
                    continue
                totals[column][label] = result["stackedNs"][0] / NS_PER[chart.unit]
                runs.add(len(result["wallNs"]))
    if runs:
        # One line above the charts of a chapter says it for all of them.
        line = next((index for index in range(start, -1, -1) if "The added times are medians of" in lines[index]), None)
        if line is None:
            raise PageError(f"no line with 'The added times are medians of' above the chart '{chart.title}'")
        lines[line] = with_runs(lines[line], runs)
    lines[start:end] = draw_chart(chart, totals)
    return "\n".join(lines)


def installation_steps(results: list[dict[str, Any]]) -> dict[str, float]:
    """In ns, how long each step takes for the last case: from one hook, one in each place (a library, class or type), and several in each."""
    finds = [statistics.median(result["totalNs"]) - statistics.median(result["exceptionsNs"]) - statistics.median(result["installNs"]) for result in results]
    # A method can need several hooks, e.g. in the private subclasses of an abstract class.
    places, members = 10, 100
    member = (finds[2] - finds[1]) / (members - places)
    place = (finds[1] - finds[0]) / (places - 1) - member
    exceptions, install, attach, first_prepare, first_attach, new, all_decoders = (statistics.median(results[2][key]) for key in ("exceptionsNs", "installNs", "attachNs", "firstPrepareNs", "firstAttachNs", "newDecodersNs", "decodersNs"))
    prepare = max(0.0, install - all_decoders - attach)
    steps = {
        "exceptions": exceptions,
        "before finding": finds[0] - place - member,
        "places": place * places,
        "members": member * members,
        "new types": new,
        "known types": all_decoders - new,
        "prepare": prepare,
        "attach": attach,
        "first prepare": first_prepare,
        "first attach": first_attach,
        "other prepare": max(0.0, prepare - first_prepare),
        "other attach": max(0.0, attach - first_attach),
    }
    return {step: max(0.0, time) for step, time in steps.items()}


def check_count(rows: Iterable[str], result: dict[str, Any]) -> None:
    # Java hooks have the first one in a row of its own.
    installed = result["hooks"] - any("first hook" in label for label in rows)
    for count in (f"types of {result['values']} values", f"install {installed} hooks"):
        if not any(count in label for label in rows):
            raise PageError(f"no row '{count}' for the case '{result['name']}': change the number in _performance_rows.py and in the page")


def installation_rows(install: Data) -> Data:
    """The time up to each row of an installation chart."""
    totals: Data = defaultdict(dict)
    for device_id, cases in install.items():
        for title, names in INSTALLATION_CASES.items():
            results = [cases.get(name, {}) for name in names]
            if any("error" in result or "attachNs" not in result for result in results):
                continue
            rows = INSTALLATION_STEPS[title]
            check_count(rows, results[2])
            steps = installation_steps(results)
            total = 0.0
            for row, parts in rows.items():
                total += sum(steps[part] for part in parts)
                totals[device_id][INSTALLATION[title][row]] = {"wallNs": results[2]["totalNs"], "stackedNs": [total]}
    return totals


def page_sentences(data: dict[str, Data], devices: dict[str, Device], columns: set[str]) -> list[Sentence]:
    """The sentences whose benchmarks have results of all devices of the page."""
    measured = next((device.environment for device in devices.values() if "date" in device.environment), {})
    versions = [
        Sentence("measured on Android and iOS in {}.", ("hooks",), lambda: [f"{date.fromisoformat(measured['date']):%B %Y}"]),
        Sentence("frooky at commit `{}`, Frida {} and QuickJS", ("hooks",), lambda: [measured["frooky"], measured["frida"]]),
    ]

    def is_complete(kind: str) -> bool:
        if kind == "host":
            return bool(data[kind])
        return columns <= {devices[device_id].column for device_id in data[kind]}

    return [sentence for sentence in versions + sentences(data) if all(map(is_complete, sentence.needs))]


def replace_numbers(text: str, sentence: Sentence) -> str:
    parts = [re.escape(part) for part in sentence.text.split("{}")]
    pattern = re.compile(r"([^|\n]+?)".join(parts))
    if (found := len(pattern.findall(text))) != 1:
        raise PageError(f"{found} sentences like '{sentence.text}' instead of 1: change it in the page or in _performance_sentences.py")
    return pattern.sub(lambda _: sentence.text.format(*sentence.numbers()), text)


def page_columns(text: str) -> set[str]:
    """The devices of the page, as its tables name them."""
    return {column for line in text.split("\n") if line.startswith("|") for column in columns_of(line) if column.startswith("API ") or column in IOS}


def fill_page(text: str, data: dict[str, Data], devices: dict[str, Device]) -> str:
    columns = page_columns(text)
    for table in page_tables(data):
        if table.data:
            text = fill_table(text, table, devices)
    text = fill_examples(text, data["hooks"], devices)
    for chart in CHARTS:
        results = installation_rows(data["install"]) if chart.title in INSTALLATION else data["hooks"]
        if results:
            text = fill_chart(text, chart, results, devices)
    for sentence in page_sentences(data, devices, columns):
        text = replace_numbers(text, sentence)
    return text


def read_pages() -> str:
    return PAGE_BREAK.join(page.read_text(encoding="utf-8") for page in PAGES)


def update_pages(files: Iterable[Path]) -> None:
    data, devices = read_results(files)
    text = fill_page(read_pages(), data, devices)
    for page, content in zip(PAGES, text.split(PAGE_BREAK), strict=True):
        page.write_text(content, encoding="utf-8")
    prettier = AGENT_DIR / "node_modules" / "prettier" / "bin" / "prettier.cjs"
    subprocess.run(["node", str(prettier), "--write", "--log-level", "warn", *map(str, PAGES)], cwd=AGENT_DIR, check=True)
    if any(run["dropped"] for cases in data["load"].values() for result in cases.values() for run in result.get("runs", [])):
        print("Events were dropped, but the page says that none were: change the text", file=sys.stderr)
    for kind in (kind for kind in BENCHMARKS if data[kind]):
        missing = page_columns(text) - {devices[device_id].column for device_id in data[kind]}
        print(f"{kind} of all devices" + (f" except {', '.join(sorted(missing))}" if missing else ""), flush=True)


def change_of(file: Path) -> int | None:
    return file.stat().st_mtime_ns if file.exists() else None


def measure(directory: Path, only: list[str] | None, devices: list[str], update: Callable[[list[Path]], None]) -> None:
    """Runs the benchmarks that have no file yet, or those of `only` in any case, and updates the page whenever a device is done. They run at
    the same time, each on the machines that are free."""
    directory.mkdir(parents=True, exist_ok=True)
    files = {name: directory / f"{name}.json" for name in BENCHMARKS}
    unfinished = {name: directory / f"{name}.unfinished.json" for name in BENCHMARKS}
    running: dict[str, subprocess.Popen[bytes]] = {}
    for name in only or BENCHMARKS:
        if files[name].exists() and not only:
            print(f"Not measured again, as the file exists: {files[name]}")
            continue
        unfinished[name].unlink(missing_ok=True)
        command, *options = BENCHMARKS[name]
        print(f"Running benchmark.py {command} {' '.join(options)}", flush=True)
        selection = [option for device in devices for option in ("-d", device)]
        running[name] = subprocess.Popen([sys.executable, str(ROOT / "scripts" / "benchmark.py"), command, *selection, *options, "-o", str(unfinished[name])], cwd=ROOT)
    changes: dict[str, int | None] = {}
    while running:
        for name, process in list(running.items()):
            exit_code = process.poll()
            change = change_of(unfinished[name])
            if change != changes.get(name):
                changes[name] = change
                update([file for other in BENCHMARKS for file in ([unfinished[other]] if other in running else [files[other]]) if file.exists()])
            if exit_code is None:
                continue
            if exit_code:
                print(f"benchmark.py {BENCHMARKS[name][0]} reported a failure, see above", file=sys.stderr, flush=True)
            if unfinished[name].exists():
                unfinished[name].replace(files[name])
            del running[name]
        time.sleep(FILE_CHECK_SECONDS)


def update_or_report(files: list[Path]) -> None:
    """The measurement goes on, as its files can update the page later."""
    try:
        update_pages(files)
    except PageError as error:
        print(f"The performance pages are unchanged: {error}", file=sys.stderr, flush=True)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("files", nargs="*", type=Path, help="JSON files of the benchmark scripts. If two have the same case of a device, the last one counts")
    parser.add_argument(
        "--measure",
        type=Path,
        metavar="FOLDER",
        help="Run all benchmarks on one device for each column of the page, write their files into this folder, and update the page whenever a device is done. Benchmarks that have a file there aren't run again",
    )
    parser.add_argument("--only", nargs="+", choices=BENCHMARKS, help="With --measure: only run these benchmarks, also if the folder has their files")
    parser.add_argument("-d", "--device", dest="devices", action="append", help="With --measure: only this device (repeatable)")
    parser.add_argument("--stability", action="store_true", help="With --measure: also run all stability tests on all devices, or those of -d, on each computer once its benchmarks are done")
    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    if (args.only or args.devices or args.stability) and not args.measure:
        parser.error("--only, -d and --stability need --measure <folder>")
    if bool(args.files) == bool(args.measure):
        parser.error("pass either the files of the benchmarks or --measure <folder>")
    files = args.files
    stability = None
    if args.measure:
        from benchmark_lib._page_devices import StabilityTests, available_devices, one_per_column

        available = available_devices(args.devices)
        devices = available if args.devices else one_per_column(available, page_columns(read_pages()))
        stability = StabilityTests(available, devices) if args.stability else None

        def update(files: list[Path]) -> None:
            update_or_report(files)
            if stability:
                stability.start_after(files, len(BENCHMARKS))

        measure(args.measure, args.only, [device.id for device in devices], update)
        files = [file for name in BENCHMARKS if (file := args.measure / f"{name}.json").exists()]
    problem = None
    try:
        update_pages(files)
        print("Check by hand: the text that compares or explains the numbers, and the devices and machines at the top.", flush=True)
    except PageError as error:
        problem = f"The performance pages are unchanged: {error}"
        print(problem, file=sys.stderr, flush=True)
    is_stable = stability is None or stability.finish()
    return 1 if problem or not is_stable else 0
