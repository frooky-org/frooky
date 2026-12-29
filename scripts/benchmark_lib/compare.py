"""Run benchmarks with an earlier version and with the working tree on the same devices, and show what got slower or faster (docs/develop.md)."""

from __future__ import annotations

import argparse
import json
import re
import statistics
import subprocess
import sys
import threading
import time
from collections import defaultdict
from collections.abc import Callable, Iterable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any

import frida
from device_lib._device import ROOT, Device
from device_lib._device_selection import add_common_args, add_selection_args, apply_adb_host, select_devices, split_unreachable
from release_lib._baseline import baseline, last_release, python_environment

from benchmark_lib._benchmark import by_machine
from benchmark_lib._performance_rows import END_TO_END
from benchmark_lib.hooks import FRIDA_ALONE, NOT_HOOKED, problem_of
from benchmark_lib.load import rate
from benchmark_lib.tables import number

OLDEST_VERSION = "v0.13.0b1"
BEFORE, NOW = "before", "now"
RUNS = 3
SAME = 1.07
UNCLEAR = "unclear"
BOLD_FROM = 1.5
MULTIPLICATION_SIGN = "\N{MULTIPLICATION SIGN}"
VERSIONS_FILE = "versions.json"
RUN_FILE = re.compile(r".+-(?P<command>[a-z]+)-(?P<version>before|now)-\d+\.json")

IMPORT_BENCHMARK = "import sys; sys.path.insert(0, 'scripts'); import benchmark; from benchmark_lib import _benchmark; "
BUILD = IMPORT_BENCHMARK + "[_benchmark.compile_benchmark(name) for name in sys.argv[1:]]"
# A build during the measurements would slow down the other devices of this machine.
RUN_BUILT = IMPORT_BENCHMARK + "_benchmark.compile_benchmark = lambda name: _benchmark.AGENT_DIR / 'dist' / f'benchmark-{name}.js'; sys.exit(benchmark.main())"


def order_of(runs: int) -> list[tuple[str, int]]:
    """before, now, now, before, before, now, ...: a device that gets warmer or slower during the runs hits both versions the same."""
    return [(version, run) for run in range(1, runs + 1) for version in ((BEFORE, NOW) if run % 2 else (NOW, BEFORE))]


@dataclass(frozen=True)
class Benchmark:
    title: str
    unit: str
    options: tuple[str, ...]
    bundle: str
    # What was measured and its time in the unit. Less is better.
    time_of: Callable[[dict[str, Any]], tuple[str, float]]
    method: str


def hook_time(result: dict[str, Any]) -> tuple[str, float]:
    for key, part in (("wallNs", ""), ("stackTraceNs", ", only the stack trace"), ("decodingNs", ", only decoding")):
        if times := result.get(key):
            return part, statistics.median(times) / 1e3
    return "", 0


BENCHMARKS = {
    "hooks": Benchmark("Time per hooked call", "µs", ("--documented",), "{}", hook_time, "5 rounds of calls in a loop on one thread"),
    "install": Benchmark("Time until all hooks are installed", "ms", (), "install-{}", lambda result: ("", statistics.median(result["totalNs"]) / 1e6), "3 installations"),
    "load": Benchmark("Time per event until it is in the output file", "µs", ("--rounds", "3"), "{}", lambda result: ("", 1e6 / rate(result, "events")), "3 loads"),
}


@dataclass
class Row:
    device: str
    case: str
    part: str = ""
    before: list[float] = field(default_factory=list)
    now: list[float] = field(default_factory=list)

    @property
    def ratio(self) -> float:
        return statistics.median(self.now) / statistics.median(self.before)

    @property
    def differs(self) -> bool:
        return max(self.ratio, 1 / self.ratio) > SAME

    @property
    def overlaps(self) -> bool:
        return min(self.now) <= max(self.before) and min(self.before) <= max(self.now)

    @property
    def unclear(self) -> bool:
        return self.differs and self.overlaps

    @property
    def slower(self) -> bool:
        return self.differs and not self.overlaps and self.ratio > 1

    def gain(self) -> str:
        if not self.differs:
            return "same"
        if self.unclear:
            return UNCLEAR
        factor = max(self.ratio, 1 / self.ratio)
        text = f"{factor:.{0 if factor >= 10 else 1}f}{MULTIPLICATION_SIGN}" + (" slower" if self.slower else "")
        return f"**{text}**" if round(factor, 1) >= BOLD_FROM else text


LANGUAGES = {"native": "Native", "java": "Java", "objc": "Objective-C", "swift": "Swift (preview)"}
# Without the number of a note.
CHART_LABELS = {str(case): label.rstrip(" ¹²³⁴⁵⁶").removeprefix("+ ") for rows in END_TO_END.values() for label, case in rows.items()}
# Names of classes, settings and patterns, e.g. `NSURL`, `argFilter`, `lib*.so` or `java.security.*`.
CODE = re.compile(r"\[+String\]+|struct \w+ \*|byte\[\]|-?[\w.]*\*[\w.*]*|\b\w+(?:\.\w+)+|\b[a-z]+[A-Z]\w*|\b[A-Z]\w*[A-Z]\w*|\b(?:int|Int|Bool|Double|String|Intent)\b")


def row_name(case: str, part: str = "") -> str:
    """`java: hook with an ArrayList of 1 strings` as ``Java: `ArrayList` of 1 strings``."""
    kind, _, what = case.partition(": ")
    language, _, rest = kind.partition(" ")
    what = CHART_LABELS.get(case) or re.sub(r"^hook(?: with (?:an? )?|, )", "", what)
    return f"{' '.join(filter(None, [LANGUAGES.get(language, language), rest]))}: {CODE.sub(r'`\g<0>`', what)}{part}"


@dataclass
class Results:
    rows: dict[tuple[str, str], Row] = field(default_factory=dict)
    platforms: dict[str, str] = field(default_factory=dict)
    # The number of runs with results, by device and version.
    runs: dict[str, dict[str, int]] = field(default_factory=lambda: defaultdict(lambda: {BEFORE: 0, NOW: 0}))
    # Of each case of a run without a time: the device, the version, the case and why.
    problems: list[tuple[str, str, str, str]] = field(default_factory=list)
    # Of the calls of each load, in percent, by device and case.
    dropped: dict[tuple[str, str], dict[str, list[float]]] = field(default_factory=lambda: defaultdict(lambda: {BEFORE: [], NOW: []}))

    def compared(self) -> list[Row]:
        return [row for row in self.rows.values() if row.before and row.now]


def run_files(folder: Path, command: str) -> list[tuple[str, Path]]:
    """The version and the path of each file."""
    matches = [(RUN_FILE.fullmatch(path.name), path) for path in sorted(folder.glob("*.json"))]
    return [(match["version"], path) for match, path in matches if match and match["command"] == command]


def error_of(result: dict[str, Any]) -> str | None:
    # `benchmark.py load` also counts the events about the hooks themselves, and then reports more events than calls as lost ones.
    if result.get("runs") and all(run["lost"] <= 0 for run in result["runs"]):
        return None
    return problem_of(result)


def read_results(folder: Path, command: str) -> Results:
    results = Results()
    for version, path in run_files(folder, command):
        for report in json.loads(path.read_text(encoding="utf-8")):
            title = report["device"]
            if title == "host":
                continue
            device = id_of(title)
            results.platforms.setdefault(device, platform_of(title))
            results.runs[device][version] += 1
            for result in report["results"]:
                case = result["name"]
                if case.partition(": ")[2] in (NOT_HOOKED, FRIDA_ALONE):
                    continue
                results.dropped[device, case][version] += [100 * run["dropped"] / max(1, run["calls"]) for run in result.get("runs", [])]
                problem = error_of(result)
                part, value = ("", 0.0) if problem else BENCHMARKS[command].time_of(result)
                row = results.rows.setdefault((device, case), Row(device, case))
                if value > 0:
                    row.part = part
                    (row.before if version == BEFORE else row.now).append(value)
                else:
                    results.problems.append((device, version, case, problem or "no time"))
    return results


def id_of(title: str) -> str:
    return title.split(" (")[0]


def platform_of(title: str) -> str:
    match = re.search(r"\(((?:Android|iOS)[^,)]*)", title)
    return match[1] if match else "Unknown version"


def decimals_for(values: Iterable[float]) -> int:
    """From the lower quartile, as a few very long times would hide what changed in the short ones."""
    ordered = sorted(values)
    low = ordered[len(ordered) // 4]
    return 2 if low < 10 else 1 if low < 100 else 0


def markdown_table(rows: list[Row], unit: str) -> str:
    devices = list(dict.fromkeys(row.device for row in rows))
    cells = {(row.device, row.case): row for row in rows}
    names = dict(sorted({row.case: row_name(row.case, row.part) for row in rows}.items(), key=lambda item: item[1].partition(":")[0]))
    decimals = decimals_for(statistics.median(times) for row in rows for times in (row.before, row.now))
    lines = [["Hook", *(cell for device in devices for cell in (f"{device}, before ({unit})", f"Now ({unit})", "Gain"))]]
    for case, name in names.items():
        line = [name]
        for device in devices:
            row = cells.get((device, case))
            line += [number(statistics.median(row.before), decimals), number(statistics.median(row.now), decimals), row.gain()] if row else ["-"] * 3
        lines.append(line)
    widths = [max(map(len, column)) for column in zip(*lines, strict=True)]
    aligned = [[cell.rjust(width) if index else cell.ljust(width) for index, (cell, width) in enumerate(zip(line, widths, strict=True))] for line in lines]
    aligned.insert(1, ["-" * width if index == 0 else "-" * (width - 1) + ":" for index, width in enumerate(widths)])
    return "\n".join(f"| {' | '.join(line)} |" for line in aligned)


def bullets(title: str, lines: list[str]) -> list[str]:
    return ["\n".join([title, "", *(f"- {line}" for line in lines)])] if lines else []


def lines_of(results: dict[str, Results], matches: Callable[[Row], bool], describe: Callable[[Row], str]) -> list[str]:
    lines = []
    for command, result in results.items():
        found: dict[str, list[Row]] = defaultdict(list)
        for row in result.compared():
            if matches(row):
                found[row.case].append(row)
        for case, rows in sorted(found.items(), key=lambda item: -max(row.ratio for row in item[1])):
            lines.append(f'{row_name(case, rows[0].part)}: {", ".join(f"{describe(row)} on {row.device}" for row in rows)} (`--only {command} -k "{case}"`)')
    return lines


def slower_lines(results: dict[str, Results]) -> list[str]:
    return lines_of(results, lambda row: row.slower, Row.gain)


def unclear_lines(results: dict[str, Results]) -> list[str]:
    return lines_of(results, lambda row: row.unclear, lambda row: f"{' '.join(f'{value:.2f}' for value in row.before)} before, {' '.join(f'{value:.2f}' for value in row.now)} now")


def only_in_one(results: Results) -> list[str]:
    """The cases that only one version has, on a device that both ran on."""
    failed = {case for _, _, case, _ in results.problems}
    found: dict[str, str] = {}
    for row in results.rows.values():
        if all(results.runs[row.device].values()) and bool(row.before) != bool(row.now) and row.case not in failed:
            found[row.case] = BEFORE if row.before else NOW
    return [f"Only {version}: {case}" for case, version in found.items()]


def shift_lines(results: Results) -> list[str]:
    lines = []
    for device, runs in results.runs.items():
        ratios = [row.ratio for row in results.compared() if row.device == device]
        shift = f"{statistics.median(ratios):.2f}" if ratios else "nothing to compare"
        lines.append(f"{device}: {shift} (runs: {runs[BEFORE]} before, {runs[NOW]} now)")
    return lines


def missing_run_lines(results: dict[str, Results], devices: list[str], expected: int) -> list[str]:
    lines = []
    for command, result in results.items():
        for device in devices:
            runs = result.runs.get(device, {BEFORE: 0, NOW: 0})
            if min(runs.values()) < expected:
                lines.append(f"{command} on {device}: {runs[BEFORE]} of {expected} runs before, {runs[NOW]} of {expected} now")
    return lines


def dropped_lines(results: Results) -> list[str]:
    lines = []
    for (device, case), dropped in results.dropped.items():
        if dropped[BEFORE] and dropped[NOW]:
            before, now = (f"{statistics.median(dropped[version]):.1f}%" for version in (BEFORE, NOW))
            if before != now:
                lines.append(f"{row_name(case)} on {device}: {before} before, {now} now")
    return lines


def report(folder: Path) -> str:
    versions_file = folder / VERSIONS_FILE
    versions = json.loads(versions_file.read_text(encoding="utf-8")) if versions_file.is_file() else {}
    results = {command: read_results(folder, command) for command in versions.get("only") or [command for command in BENCHMARKS if run_files(folder, command)]}
    devices = versions.get("devices") or sorted({device for result in results.values() for device in result.runs})
    names = ", ".join(f"{version} = {versions[version]}" for version in (BEFORE, NOW) if version in versions)
    compared = any(result.compared() for result in results.values())
    concerns = [
        *bullets("Unclear, as the runs of both versions overlap. Measure these again:", unclear_lines(results)),
        *bullets("Not all runs have results:", missing_run_lines(results, devices, versions.get("runs", RUNS))),
        *bullets("Without a time:", [f"{device}, {version}: {case}: {problem}" for result in results.values() for device, version, case, problem in dict.fromkeys(result.problems)]),
        *bullets("Dropped events, which are not in the times:", [line for result in results.values() for line in dropped_lines(result)]),
        *bullets("Without a matching case (`hooks` only runs those of docs/performance.md):", [f"`{command}`" for command, result in results.items() if result.runs and not result.rows]),
    ]
    nothing = "No case has a time of both versions." if not compared else "Nothing got slower, but see below." if concerns else "Nothing got slower."
    parts = [*(bullets("Slower now:", slower_lines(results)) or [nothing]), *concerns]
    for command, result in results.items():
        benchmark = BENCHMARKS[command]
        platforms: dict[str, list[Row]] = defaultdict(list)
        for row in result.compared():
            platforms[result.platforms[row.device]].append(row)
        if platforms:
            parts.append(f"{benchmark.title} in {benchmark.unit}, before and now{f' ({names})' if names else ''}:")
        for platform, rows in sorted(platforms.items()):
            parts += [f"#### {platform}", markdown_table(rows, benchmark.unit)]
        parts += bullets("Median of now divided by before over all cases. Far from 1.00, the whole device or everything in frooky got slower or faster:", shift_lines(result) if platforms else [])
        parts += bullets("Not compared, as only one version has the case:", only_in_one(result))
        if platforms:
            version = f" and Frida {versions['frida']}" if "frida" in versions else ""
            parts.append(f"Measured with `scripts/benchmark.py {command}`: the median of the runs of each version, each of which is the median of {benchmark.method}, with QuickJS{version}.")
    if compared:
        parts.append('"Same" is a difference of up to about 7%, which is normal between two runs. "Unclear" is a larger one where the runs of both versions overlap.')
    return "\n\n".join(parts)


def selection_options(device: Device, args: argparse.Namespace) -> list[str]:
    options = ["-d", device.id, "--platform", device.platform]
    for name in ("adb_host", "appium", "frida_host", "frida_target", "udid", "team_id", "kind", "bundle_id"):
        if value := getattr(args, name):
            options += [f"--{name.replace('_', '-')}", value]
    return options


def build(copy: Path, commands: list[str], platforms: Iterable[str]) -> None:
    names = {BENCHMARKS[command].bundle.format(platform) for command in commands for platform in platforms}
    subprocess.run([sys.executable, "-c", BUILD, *sorted(names)], cwd=copy, env=python_environment(copy), check=True)


def run_once(copy: Path, command: str, options: list[str], output: Path) -> bool:
    arguments = [command, *BENCHMARKS[command].options, *options, "-o", str(output)]
    start = time.monotonic()
    log = output.with_suffix(".log")
    with log.open("w", encoding="utf-8") as file:
        subprocess.run([sys.executable, "-c", RUN_BUILT, *arguments], cwd=copy, env=python_environment(copy), stdout=file, stderr=subprocess.STDOUT)
    # A case that failed is in the file, and only a device that failed has none.
    passed = output.is_file()
    print(f"{output.stem}: {'done' if passed else f'FAILED, see {log},'} after {time.monotonic() - start:.0f} s", file=sys.stderr, flush=True)
    return passed


def measure(copies: dict[str, Path], devices: list[Device], args: argparse.Namespace, folder: Path) -> bool:
    """Whether all runs passed."""
    stopped = threading.Event()

    def run_group(group: list[Device]) -> bool:
        passed = True
        for device in group:
            options = [*selection_options(device, args), *(["-k", args.pattern] if args.pattern else [])]
            for command in args.only:
                for version, run in order_of(args.runs):
                    if stopped.is_set():
                        return False
                    output = folder / f"{re.sub(r'[^\w.-]', '_', device.id)}-{command}-{version}-{run}.json"
                    passed &= run_once(copies[version], command, options, output)
        return passed

    groups = by_machine(devices)
    with ThreadPoolExecutor(max_workers=len(groups)) as pool:
        try:
            return all(list(pool.map(run_group, groups)))
        except KeyboardInterrupt:
            stopped.set()
            raise


def git_output(*arguments: str) -> str | None:
    process = subprocess.run(["git", *arguments], cwd=ROOT, capture_output=True, text=True, check=False)
    return process.stdout.strip() if process.returncode == 0 else None


def check_version(ref: str) -> None:
    # None is an unknown version, for which baseline() has a message.
    if git_output("ls-tree", "--name-only", ref, "scripts/benchmark_lib/_benchmark.py") == "":
        sys.exit(f"{ref} is too old: its benchmarks can't be compared, pass {OLDEST_VERSION} or a later version")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("version", nargs="?", help=f"The earlier version: a tag, branch or commit, {OLDEST_VERSION} or later (default: the last release)")
    add_common_args(parser)
    add_selection_args(parser, allow_all=True)
    parser.add_argument("-k", dest="pattern", help="Only run the cases whose name contains this text, e.g. callerFilter")
    parser.add_argument("--only", nargs="+", choices=BENCHMARKS, default=["hooks", "install"], help="Run these benchmarks (default: hooks install). hooks only runs the cases of docs/performance.md")
    parser.add_argument("--runs", type=int, choices=range(2, 10), metavar="N", default=RUNS, help=f"Runs of each version, whose median counts (default: {RUNS})")
    parser.add_argument("-o", "--output", type=Path, metavar="FOLDER", help="Keep the files of all runs in this new folder (default: a folder in results/)")
    parser.add_argument("--only-report", type=Path, metavar="FOLDER", help="Measure nothing, and show the tables of the files in this folder")
    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    if args.only_report:
        if not any(run_files(args.only_report, command) for command in BENCHMARKS):
            parser.error(f"no files of a comparison in {args.only_report}")
        print(report(args.only_report))
        return 0
    ref = args.version or last_release()
    check_version(ref)
    folder = (args.output or ROOT / "results" / f"compare-{ref.replace('/', '_')}-{datetime.now():%Y%m%d-%H%M%S}").resolve()
    if folder.exists() and any(folder.iterdir()):
        parser.error(f"{folder} isn't empty: pass a new folder, or --only-report to show its tables")
    apply_adb_host(args.adb_host)
    selected = select_devices(args, default_all=False)
    devices, unreachable = split_unreachable(selected)
    if not devices:
        sys.exit("No matching device found (run `uv run scripts/devices.py list`)")
    with baseline(ref) as copy:
        copies = {BEFORE: copy, NOW: ROOT}
        print(f"Building the benchmarks of {ref} and of the working tree", file=sys.stderr, flush=True)
        with ThreadPoolExecutor() as pool:
            list(pool.map(lambda version: build(version, args.only, {device.platform for device in devices}), copies.values()))
        folder.mkdir(parents=True, exist_ok=True)
        versions = {
            BEFORE: git_output("describe", "--tags", "--always", ref),
            NOW: git_output("describe", "--tags", "--always", "--dirty"),
            "frida": frida.__version__,
            "devices": [device.id for device in selected],
            "only": args.only,
            "runs": args.runs,
        }
        (folder / VERSIONS_FILE).write_text(json.dumps(versions, indent=2) + "\n", encoding="utf-8")
        passed = measure(copies, devices, args, folder)
    print(report(folder))
    print(f"\nThe files of all runs are in {folder}", file=sys.stderr)
    if not passed or unreachable:
        print("Not all runs passed, see FAIL above", file=sys.stderr)
        return 1
    if not any(read_results(folder, command).compared() for command in args.only):
        print("Nothing was compared: check -k", file=sys.stderr)
        return 1
    return 0
