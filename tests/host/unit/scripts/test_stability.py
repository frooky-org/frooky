from __future__ import annotations

import json
import subprocess
import sys
from collections import Counter
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "scripts"))

from device_lib._device import ROOT, Device
from release_lib._example_runs import EXAMPLES
from stability_lib import start
from stability_lib._app_run import MEMORY
from stability_lib._memory import growing_memory, memory_table
from stability_lib.load import describe, failure_of
from stability_lib.session import LEFT_OUT, memory_problems, runs_of
from stability_lib.watch import VERSIONS, Version, difference, recorded_since

from frooky.runner.config import load_hook_config

MB = 1_000_000
ROUND = {"calls": 100, "memory": {"script": 40 * MB}}
PASSED = {"name": "native", "calls": 100, "eventsPerCall": 2, "recorded": 150, "dropped": 50, "longestWaitNs": 1e6, "callsAfterwards": 10, "recordedAfterwards": 20, "rounds": [ROUND] * 6}
ANDROID = Device(id="emulator", platform="android", kind="emulator", frida_mode="server", arch="x86_64")


def rounds(*megabytes: float, **counts: int) -> list[dict]:
    return [{"calls": 1000, **counts, "memory": {"script": int(size * MB)}} for size in megabytes]


@pytest.mark.parametrize(
    "changes",
    [
        {},
        {"dropped": 80},
        {"reloads": 5, "dropped": 0},
        {"eventsPerCall": 0, "recorded": 0, "recordedAfterwards": 0},
        {"meanwhile": 3},
        {"reloads": 5, "eventsPerCall": 0, "recorded": 0, "dropped": 0, "recordedAfterwards": 0},
        {"unloadedEvents": [7, 9]},
        {"unloadedEvents": [0, 0], "eventsPerCall": 0},
        {"rounds": rounds(40, 60, 60, 60, 60, 60.9)},
        {"rounds": rounds(40, 60, 61, 62, 63, 64, meanwhile=25)},
    ],
)
def test_a_load_passes(changes):
    result = PASSED | changes
    assert failure_of(result) is None
    assert describe(result).startswith("passed native: 100 calls")


@pytest.mark.parametrize(
    ("changes", "failure"),
    [
        ({"error": "the app ended"}, "the app ended"),
        ({"calls": 0}, "never called"),
        ({"dropped": 49}, "1 of 200 events are lost"),
        ({"recorded": 201}, "201 events of 200"),
        ({"reloads": 0}, "0 reloads"),
        ({"reloads": 5, "recorded": 0}, "5 reloads and 0 events"),
        ({"recordedAfterwards": 19}, "after the load"),
        ({"meanwhile": 0}, "no library"),
        ({"unloadedEvents": [7, 0]}, "[7, 0]"),
        ({"longestWaitNs": 3e9}, "waited 3000 ms"),
        ({"rounds": rounds(40, 60, 61, 62, 63, 64)}, "it keeps 1,000 bytes per call in the memory of the script"),
        ({"rounds": rounds(40, 60, 61, 62, 63, 64, reloads=100)}, "it keeps 10,000 bytes per reload"),
        ({"rounds": rounds(40, 60, 61, 62, 63, 64, meanwhile=10)}, "it keeps 100,000 bytes per library"),
    ],
)
def test_a_load_fails(changes, failure):
    result = PASSED | changes
    assert failure in (failure_of(result) or "")
    assert describe(result).startswith("FAILED native: ")


def test_only_the_memory_that_grows_is_named():
    before, after = {"agent": 100 * MB, "native": 20 * MB}, {"agent": 90 * MB, "native": 25 * MB}
    assert growing_memory(before, after, 1000, "call", 100) == "it keeps 5,000 bytes per call in the memory of the native"
    assert growing_memory(before, after, 1000, "call", 5000) is None


def test_the_table_has_the_first_and_the_last_sample():
    table = memory_table([{"count": count, "memory": {"agent": count * MB}} for count in range(1, 101)], "Calls").splitlines()
    assert table[0] == "| Calls | agent (MB) |"
    assert (table[2], table[-1], len(table)) == ("| 1 | 1.0 |", "| 100 | 100.0 |", 13)


def test_a_session_fails_if_its_last_third_needs_more_memory():
    def samples(*megabytes: int) -> list[dict]:
        return [{"count": 1000 * index, "memory": {"agent": size * MB}} for index, size in enumerate(megabytes)]

    assert memory_problems(samples(40, 80, 120, 120, 120, 120)) == []
    # Freed at once from time to time.
    assert memory_problems(samples(40, 130, 160, 190, 130, 160, 190, 130, 190)) == []
    assert memory_problems(samples(40, 41, 42, 43, 44, 45)) == ["it keeps 1,000 bytes per call of the test function in the memory of the agent"]
    assert memory_problems([{"count": 7, "memory": {"agent": MB}}] * 4) == ["the app stopped calling its test function after 7 calls"]


def test_a_session_has_one_run_per_app_without_the_examples_that_keep_memory():
    assert all((ROOT / EXAMPLES / example).is_file() for example in LEFT_OUT)
    runs = {run["name"]: run["hook_files"] for run in runs_of(ANDROID)}
    assert set(runs) == {"value-passing-java", "value-passing-native"}
    assert not {str(ROOT / EXAMPLES / example) for example in LEFT_OUT} & {file for files in runs.values() for file in files}


def test_the_driver_prints_what_the_host_reads():
    assert json.loads(MEMORY.findall('[driver] MEMORY {"calls":3,"native":1,"agent":2}\n')[0]) == {"calls": 3, "native": 1, "agent": 2}


VERSION = Version("", frozenset(["a", "b"]))


@pytest.mark.parametrize(
    ("recorded", "problem"),
    [
        ({"a": 10, "b": 12}, None),
        ({"a": 1}, None),
        ({}, None),
        ({"a": 10, "b": 10, "c": 1}, "records c, which it doesn't hook"),
        ({"a": 10, "b": 7}, "misses calls of b (7 of about 10 calls)"),
        ({"a": 10}, "misses calls of b (0 of about 10 calls)"),
    ],
)
def test_a_version_must_record_its_own_functions(recorded, problem):
    assert difference(Counter(recorded), VERSION) == problem


@pytest.mark.parametrize("read_before", ['{"type":"call","method":"old"}\n', '{"type":"ca'])
def test_only_complete_lines_since_the_change_are_read(tmp_path, read_before):
    output = tmp_path / "output.ndjson"
    before = '{"type":"call","method":"old"}\n'
    output.write_text(before + '{"type":"hook"}\n{"type":"call","method":"a"}\n{"type":"call","symbol":"b"}\n{"type":"ca')
    assert recorded_since(output, len(read_before)) == {"a": 1, "b": 1}


@pytest.mark.parametrize("version", [version for _, versions in VERSIONS.values() for version in versions])
def test_the_hook_files_are_as_valid_as_they_should_be(tmp_path, version):
    file = tmp_path / "watched.yaml"
    file.write_text(f"hookCollections:\n{version.hook_file}")
    if version.is_valid:
        load_hook_config(file)
    else:
        with pytest.raises(ValueError, match="watched"):
            load_hook_config(file)


def test_a_device_without_a_report_fails_the_starts(monkeypatch):
    monkeypatch.setattr(sys, "argv", ["stability.py", "-a"])
    monkeypatch.setattr(start, "select_devices", lambda *_, **__: [ANDROID, ANDROID])
    monkeypatch.setattr(start, "measure_devices", lambda *_, **__: [{"device": "a", "results": []}])
    assert start.main() == 1


@pytest.mark.parametrize(("pid", "problem"), [("4711\n", None), ("", "the app ended when frooky stopped")])
def test_an_app_has_to_go_on_without_frooky(tmp_path, monkeypatch, pid, problem):
    class Frooky:
        def __init__(self, *_, **__):
            (tmp_path / "output.ndjson").write_text(start.RESUMED)

        poll = send_signal = lambda *_: None

        def wait(self, *_):
            # As it has ended by then.
            self.poll = lambda: 0
            return 0

    monkeypatch.setattr(start.subprocess, "Popen", Frooky)
    monkeypatch.setattr(start, "_adb", lambda *_: subprocess.CompletedProcess([], 0, stdout=pid))
    monkeypatch.setattr(start, "RUN_SECONDS", 0)
    monkeypatch.setattr(start, "AFTER_SECONDS", 0)
    assert start.start_once(ANDROID, False, tmp_path) == problem
