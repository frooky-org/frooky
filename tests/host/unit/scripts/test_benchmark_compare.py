# ruff: noqa: RUF001
from __future__ import annotations

import json
import subprocess
import sys
from contextlib import contextmanager
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "scripts"))

from benchmark_lib import compare
from benchmark_lib.compare import Row, decimals_for, only_in_one, order_of, read_results, report, row_name, slower_lines
from device_lib._device import Device

EMULATOR = "emulator-5554 (Android 16, API 36)"
PHONE = "phone (Android 16, API 36)"
SIMULATOR = "ios-simulator (iOS 27.3, simulator/gadget)"
INT, TEXT = "native: hook with an int", "java: hook with a string of 16 characters"
DEVICES = [
    Device(id="a", platform="android", kind="emulator", frida_mode="server"),
    Device(id="b", platform="android", kind="emulator", frida_mode="server"),
    Device(id="host.example:27042", platform="ios", kind="device", frida_mode="gadget", frida_host="host.example:27042"),
]


def write_run(folder: Path, version: str, run: int, times: dict[str, float], device: str = EMULATOR, command: str = "hooks") -> None:
    key, scale = ("wallNs", 1e3) if command == "hooks" else ("totalNs", 1e6)
    results = [{"name": name, key: [time * scale, time * scale, time * scale * 9]} for name, time in times.items()]
    (folder / f"{device.split()[0].replace(':', '_')}-{command}-{version}-{run}.json").write_text(json.dumps([{"device": device, "results": results}]))


def write_comparison(folder: Path, before: tuple[float, float], now: tuple[float, float], device: str = EMULATOR) -> None:
    (folder / "versions.json").write_text(json.dumps({"runs": 2}))
    for version, times in (("before", before), ("now", now)):
        for run, time in enumerate(times, 1):
            write_run(folder, version, run, {INT: time}, device)


@pytest.mark.parametrize(
    ("before", "now", "gain"),
    [
        ([10, 10], [10.6, 10.6], "same"),
        ([10.6, 10.6], [10, 10], "same"),
        ([10, 10], [10.8, 10.8], "1.1× slower"),
        ([10.8, 10.8], [10, 10], "1.1×"),
        ([10, 10], [12, 12.4], "1.2× slower"),
        ([12, 12.4], [10, 10], "1.2×"),
        # One run of each version is on the side of the other one.
        ([10, 13], [12, 16], "unclear"),
        ([12, 16], [10, 13], "unclear"),
        ([10, 13], [10, 13.5], "same"),
        # The middle run counts, so an outlier changes nothing, but leaves the result unclear if it is among the other runs.
        ([10, 10, 10], [12, 12, 30], "1.2× slower"),
        ([10, 10, 30], [12, 12, 12], "unclear"),
        ([15, 15], [10, 10], "**1.5×**"),
        ([10, 10], [30, 30], "**3.0× slower**"),
        ([10, 10], [14.6, 14.6], "**1.5× slower**"),
        ([190, 190], [10, 10], "**19×**"),
        # The median counts, not the shortest time.
        ([10, 10, 10], [10.5, 20, 20], "**2.0× slower**"),
    ],
)
def test_gain(before, now, gain):
    assert Row(EMULATOR, INT, before, now).gain() == gain


@pytest.mark.parametrize(
    ("case", "name"),
    [
        (INT, "Native: `int`"),
        ("java: hook with an ArrayList of 10 strings", "Java: `ArrayList` of 10 strings"),
        ("objc: 1 method in NSURL*", "Objective-C: 1 method in `NSURL*`"),
        ("native: SSL_write of lib*.so", "Native: `SSL_write` of `lib*.so`"),
        ("native end to end: simple hook", "Native end to end: record the call (frooky)"),
        ("native end to end: complex decoder", "Native end to end: `struct sockaddr *` argument"),
        ("swift: hook with a String", "Swift (preview): `String`"),
    ],
)
def test_rows_are_named_for_users(case, name):
    assert row_name(case) == name


@pytest.mark.parametrize(("values", "decimals"), [([0.5, 2, 3, 900], 2), ([11, 40, 70, 6000], 1), ([250, 300, 400], 0)])
def test_decimals_for(values, decimals):
    assert decimals_for(values) == decimals


def test_the_report_has_a_table_per_platform_in_the_style_of_benchmark_tables(tmp_path):
    write_comparison(tmp_path, (10, 11), (20, 22))
    write_comparison(tmp_path, (40, 40), (20, 20), PHONE)
    write_comparison(tmp_path, (30, 30), (30, 30), SIMULATOR)
    (tmp_path / "versions.json").write_text(json.dumps({"before": "v1", "now": "v1-2-gabc", "frida": "17.1", "runs": 2}))

    text = report(tmp_path)

    assert text.startswith(f'Slower now:\n\n- Native: `int`: **2.0× slower** on emulator-5554 (`--only hooks -k "{INT}"`)\n\nTime per hooked call in µs, before and now (before = v1, now = v1-2-gabc):')
    assert (
        """#### Android 16

| Hook          | emulator-5554, before (µs) | Now (µs) |            Gain | phone, before (µs) | Now (µs) |     Gain |
| ------------- | -------------------------: | -------: | --------------: | -----------------: | -------: | -------: |
| Native: `int` |                       10.5 |     21.0 | **2.0× slower** |               40.0 |     20.0 | **2.0×** |

#### iOS 27.3
"""
        in text
    )
    assert "- emulator-5554: 2.00 (runs: 2 before, 2 now)\n- ios-simulator: 1.00 (runs: 2 before, 2 now)\n- phone: 0.50" in text
    assert "QuickJS and Frida 17.1." in text


def test_an_unclear_case_is_listed_to_be_measured_again(tmp_path):
    write_comparison(tmp_path, (10, 13), (12, 16))
    text = report(tmp_path)
    assert text.startswith("Nothing got slower, but see below.")
    assert f'Measure these again:\n\n- Native: `int`: 10.00 13.00 before, 12.00 16.00 now on emulator-5554 (`--only hooks -k "{INT}"`)' in text


@pytest.mark.parametrize("runs", [2, 3])
def test_the_versions_take_turns(runs):
    order = [version for version, _ in order_of(runs)]
    assert order == ["before", "now", "now", "before", "before", "now"][: 2 * runs]


def test_the_slowest_case_comes_first(tmp_path):
    for run in (1, 2):
        write_run(tmp_path, "before", run, {INT: 10, TEXT: 10})
        write_run(tmp_path, "now", run, {INT: 12, TEXT: 14})
    assert [line.partition(":")[0] for line in slower_lines({"hooks": read_results(tmp_path, "hooks")})] == ["Java", "Native"]


def test_a_case_of_one_version_is_listed_and_not_compared(tmp_path):
    write_run(tmp_path, "before", 1, {INT: 10, "native: old": 5})
    write_run(tmp_path, "now", 1, {INT: 10, "native: new": 5})
    results = read_results(tmp_path, "hooks")
    assert [row.case for row in results.compared()] == [INT]
    assert only_in_one(results) == ["Only before: native: old", "Only now: native: new"]


def test_a_device_without_all_runs_is_listed_at_the_top(tmp_path):
    write_comparison(tmp_path, (30, 30), (30, 30), SIMULATOR)
    assert report(tmp_path).startswith("Nothing got slower.\n")
    for run in (1, 2):
        write_run(tmp_path, "before", run, {INT: 10}, PHONE)
    (tmp_path / "versions.json").write_text(json.dumps({"devices": ["ios-simulator", "phone", "gone"], "only": ["hooks", "install"], "runs": 2}))
    assert report(tmp_path).startswith(
        """Nothing got slower, but see below.

Not all runs have results:

- hooks on phone: 2 of 2 runs before, 0 of 2 now
- hooks on gone: 0 of 2 runs before, 0 of 2 now
- install on ios-simulator: 0 of 2 runs before, 0 of 2 now
- install on phone: 0 of 2 runs before, 0 of 2 now
- install on gone: 0 of 2 runs before, 0 of 2 now

Time per hooked call"""
    )


def test_a_device_whose_title_changes_is_one_device(tmp_path):
    for run in (1, 2):
        write_run(tmp_path, "before", run, {INT: 10}, "iphone (iOS, device/gadget)")
        write_run(tmp_path, "now", run, {INT: 20}, "iphone (iOS 27.3, device/gadget)")
    assert "- iphone: 2.00 (runs: 2 before, 2 now)" in report(tmp_path)


def write_load(folder: Path, version: str, dropped: int) -> None:
    loads = [{"events": 100 - dropped, "seconds": (100 - dropped) / 100, "lost": 0, "calls": 100, "dropped": dropped}]
    for run in (1, 2, 3):
        (folder / f"a-load-{version}-{run}.json").write_text(json.dumps([{"device": "a", "results": [{"name": INT, "runs": loads}]}]))


@pytest.mark.parametrize(("now", "listed"), [(50, True), (10, False)])
def test_other_dropped_events_are_listed(tmp_path, now, listed):
    write_load(tmp_path, "before", 10)
    write_load(tmp_path, "now", now)
    text = report(tmp_path)
    assert ("- Native: `int` on a: 10.0% before, 50.0% now" in text) is listed
    assert text.startswith("Nothing got slower, but see below." if listed else "Nothing got slower.\n")


def test_a_benchmark_without_a_matching_case_is_listed(tmp_path):
    for version in ("before", "now"):
        for run in (1, 2):
            write_run(tmp_path, version, run, {})
            write_run(tmp_path, version, run, {INT: 10}, command="install")
    text = report(tmp_path)
    assert "Without a matching case:\n\n- `hooks`\n\nTime until" in text


def test_a_failed_case_is_a_problem_and_not_a_new_case(tmp_path):
    write_run(tmp_path, "before", 1, {INT: 10})
    failed = [{"device": EMULATOR, "results": [{"name": INT, "error": "the app ended: gone"}]}]
    (tmp_path / "emulator-5554-hooks-now-1.json").write_text(json.dumps(failed))
    assert only_in_one(read_results(tmp_path, "hooks")) == []
    text = report(tmp_path)
    assert text.startswith("No case has a time of both versions.")
    assert f"- emulator-5554, now: {INT}: the app ended: gone" in text


def test_a_load_that_lost_events_has_no_time(tmp_path):
    lossy = {"name": INT, "error": "3 events are lost", "runs": [{"events": 10, "seconds": 1, "lost": 3, "calls": 13, "dropped": 0}]}
    (tmp_path / "a-load-now-1.json").write_text(json.dumps([{"device": "a", "results": [lossy]}]))
    assert read_results(tmp_path, "load").problems == [("a", "now", INT, "3 events are lost")]


def test_calls_without_frooky_and_the_host_are_left_out(tmp_path):
    write_run(tmp_path, "before", 1, {INT: 10, "native: not hooked": 0.001})
    write_run(tmp_path, "before", 2, {"default": 10}, "host")
    assert [case for _, case in read_results(tmp_path, "hooks").rows] == [INT]


@pytest.mark.parametrize(
    ("command", "result", "value"),
    [
        ("hooks", {"wallNs": [2000], "decodingNs": [1000]}, 2),
        ("install", {"totalNs": [5e6], "installNs": [1e6]}, 5),
        ("load", {"runs": [{"events": 100_000, "seconds": 2, "lost": -1, "calls": 99_999, "dropped": 0}], "error": "1 events are lost"}, 20),
    ],
)
def test_the_time_of_each_benchmark(tmp_path, command, result, value):
    (tmp_path / f"a-{command}-now-1.json").write_text(json.dumps([{"device": "a", "results": [{"name": INT, **result}]}]))
    assert read_results(tmp_path, command).rows["a", INT].now == [pytest.approx(value)]


@pytest.fixture
def runs(monkeypatch, tmp_path):
    """Runs `compare` with DEVICES and without a device: the runs, whose files have the same times for both versions."""
    recorded: list[tuple[Path, str]] = []

    @contextmanager
    def baseline(ref):
        recorded.append((Path(ref), "baseline"))
        yield tmp_path / "copy"

    def run_once(copy: Path, command: str, options: list[str], output: Path) -> bool:
        assert options[0] == "-d"
        recorded.append((copy, output.name))
        version, run = output.stem.split("-")[-2:]
        write_run(output.parent, version, int(run), {} if "NO CASE" in options else {INT: 10}, options[1], command)
        return "FAILS" not in options or output.stem != "a-hooks-now-1"

    monkeypatch.setattr(compare, "baseline", baseline)
    monkeypatch.setattr(compare, "build", lambda copy, *_: recorded.append((copy, "build")))
    monkeypatch.setattr(compare, "run_once", run_once)
    monkeypatch.setattr(compare, "select_devices", lambda *_, **__: DEVICES)
    monkeypatch.setattr(compare, "split_unreachable", lambda devices: (devices, []))
    return recorded


def run_main(monkeypatch, *arguments: str) -> int:
    monkeypatch.setattr(sys, "argv", ["benchmark.py compare", *arguments])
    return compare.main()


def test_both_versions_are_built_first_and_then_run_in_turns(monkeypatch, tmp_path, runs):
    assert run_main(monkeypatch, "HEAD", "-a", "--only", "hooks", "-o", str(tmp_path / "out")) == 0
    copies = {"before": tmp_path / "copy", "now": compare.ROOT}
    assert sorted(runs[1:3]) == sorted((copy, "build") for copy in copies.values())
    order = ["before-1", "now-1", "now-2", "before-2", "before-3", "now-3"]
    # The first two are on the same machine, so one comes after the other.
    local = [(copy, name) for copy, name in runs[3:] if name[0] in "ab"]
    assert local == [(copies[run.partition("-")[0]], f"{device}-hooks-{run}.json") for device in "ab" for run in order]
    assert [name for _, name in runs[3:] if name.startswith("host")] == [f"host.example_27042-hooks-{run}.json" for run in order]


def test_the_last_release_is_the_default(monkeypatch, tmp_path, runs):
    monkeypatch.setattr(compare, "last_release", lambda: "v0.13.0b1")
    monkeypatch.setattr(compare, "git_output", lambda *arguments: " ".join(arguments))
    assert run_main(monkeypatch, "-a", "-o", str(tmp_path / "out")) == 0
    assert runs[0] == (Path("v0.13.0b1"), "baseline")
    versions = json.loads((tmp_path / "out" / "versions.json").read_text())
    assert versions["before"] == "describe --tags --always v0.13.0b1"
    assert versions["devices"] == ["a", "b", "host.example:27042"]
    assert (versions["only"], versions["runs"]) == (["hooks", "install"], 3)


def test_an_unreachable_device_fails_the_comparison(monkeypatch, tmp_path, runs, capsys):
    monkeypatch.setattr(compare, "split_unreachable", lambda devices: (devices[:1], devices[1:]))
    assert run_main(monkeypatch, "HEAD", "-a", "-o", str(tmp_path / "out")) == 1
    assert "- hooks on b: 0 of 3 runs before, 0 of 3 now" in capsys.readouterr().out


def test_a_pattern_without_a_case_fails_the_comparison(monkeypatch, tmp_path, runs):
    assert run_main(monkeypatch, "HEAD", "-a", "-k", "NO CASE", "-o", str(tmp_path / "out")) == 1


def test_a_failed_run_fails_the_comparison(monkeypatch, tmp_path, runs):
    assert run_main(monkeypatch, "HEAD", "-a", "-k", "FAILS", "-o", str(tmp_path / "out")) == 1


def test_a_folder_with_files_is_not_mixed_with_new_runs(monkeypatch, tmp_path, runs):
    (tmp_path / "file").touch()
    with pytest.raises(SystemExit):
        run_main(monkeypatch, "HEAD", "-a", "-o", str(tmp_path))
    assert runs == []


def test_only_report_measures_nothing(monkeypatch, tmp_path, runs, capsys):
    write_comparison(tmp_path, (10, 10), (20, 20))
    assert run_main(monkeypatch, "--only-report", str(tmp_path)) == 0
    assert runs == []
    assert capsys.readouterr().out.startswith("Slower now:")


def test_a_version_without_comparable_benchmarks_is_too_old(monkeypatch):
    monkeypatch.setattr(compare, "git_output", lambda *_: "")
    with pytest.raises(SystemExit, match=r"v0\.1\.0 is too old"):
        compare.check_version("v0.1.0")


def test_a_version_is_built_that_expects_the_folder_of_the_built_agent(tmp_path, monkeypatch):
    agent = tmp_path / "frooky" / "agent"
    agent.mkdir(parents=True)
    has_folder = []
    monkeypatch.setattr(compare.subprocess, "run", lambda *_, **__: has_folder.append((agent / "dist").is_dir()))
    compare.build(tmp_path, ["hooks"], ["android"])
    assert has_folder == [True]


@pytest.mark.parametrize(("options", "arguments"), [('"--documented"', "hooks --documented"), ("", "hooks")])
def test_a_run_uses_the_code_of_its_version_and_the_built_benchmark(tmp_path, options, arguments):
    scripts = tmp_path / "scripts"
    (scripts / "benchmark_lib").mkdir(parents=True)
    (scripts / "benchmark_lib" / "__init__.py").touch()
    (scripts / "benchmark_lib" / "hooks.py").write_text(options)
    (scripts / "benchmark_lib" / "_benchmark.py").write_text("from pathlib import Path\nAGENT_DIR = Path('agent')\ndef compile_benchmark(name):\n    raise AssertionError('built again')\n")
    (scripts / "benchmark.py").write_text("import sys\nfrom pathlib import Path\nfrom benchmark_lib import _benchmark\ndef main():\n    Path(sys.argv[-1]).write_text(f\"{' '.join(sys.argv[1:-2])} {_benchmark.compile_benchmark('ios').as_posix()}\")\n    return 0\n")
    output = tmp_path / "a-hooks-now-1.json"
    assert compare.run_once(tmp_path, "hooks", [], output), output.with_suffix(".log").read_text()
    assert output.read_text() == f"{arguments} agent/dist/benchmark-ios.js"
    output.unlink()
    (scripts / "benchmark.py").write_text("def main():\n    return 1\n")
    assert not compare.run_once(tmp_path, "hooks", [], output)


def test_a_missing_version_is_left_to_the_message_of_the_baseline():
    assert subprocess.run(["git", "rev-parse", "--verify", "--quiet", "no-such-version"], cwd=compare.ROOT, capture_output=True).returncode
    compare.check_version("no-such-version")
