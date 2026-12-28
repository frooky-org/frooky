from __future__ import annotations

import json
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "scripts"))

from benchmark_lib import _benchmark, hooks, load, startup, stress
from benchmark_lib._benchmark import App, measure_devices, run_cases, write_reports
from device_lib._device import Device

DEVICES = [Device(id=name, platform="android", kind="emulator", frida_mode="server") for name in ("a", "b", "c")]
SIMULATOR = Device(id="simulator", platform="ios", kind="simulator", frida_mode="local")


def test_the_output_file_has_each_device_as_soon_as_it_is_done(tmp_path):
    output = tmp_path / "output.json"
    written = []

    def run(device: Device) -> dict | None:
        written.append(json.loads(output.read_text()) if output.exists() else [])
        return None if device.id == "b" else {"device": device.id}

    reports = measure_devices(DEVICES, run, output, first_reports=[{"device": "host"}])

    assert reports == [{"device": "a"}, {"device": "c"}]
    assert written == [[], [{"device": "host"}, {"device": "a"}], [{"device": "host"}, {"device": "a"}]]
    assert json.loads(output.read_text()) == [{"device": "host"}, *reports]


def test_the_folder_of_the_output_file_is_created(tmp_path):
    write_reports(tmp_path / "new" / "output.json", [{"device": "a"}])
    assert json.loads((tmp_path / "new" / "output.json").read_text()) == [{"device": "a"}]


def test_a_device_that_fails_does_not_end_the_others(capsys):
    def run(device: Device) -> dict:
        if device.id == "b":
            raise subprocess.CalledProcessError(1, "adb")
        return {"device": device.id}

    assert measure_devices(DEVICES, run, None) == [{"device": "a"}, {"device": "c"}]
    assert "b: CalledProcessError: Command 'adb'" in capsys.readouterr().err


@pytest.mark.parametrize("command", [startup, stress])
def test_a_device_without_a_report_fails_the_run(monkeypatch, command):
    monkeypatch.setattr(sys, "argv", ["benchmark.py", "-a"])
    monkeypatch.setattr(command, "select_devices", lambda *_, **__: DEVICES)
    monkeypatch.setattr(command, "measure_devices", lambda *_: [{"device": "a", "results": []}])
    assert command.main() == 1


@pytest.mark.parametrize(("command", "options", "devices"), [(hooks, [], []), (hooks, ["--runtime", "v8"], [SIMULATOR]), (load, ["--stress"], []), (startup, [], [])])
def test_a_run_without_a_device_fails(monkeypatch, command, options, devices):
    monkeypatch.setattr(sys, "argv", ["benchmark.py", *options])
    for module in (_benchmark, startup):
        monkeypatch.setattr(module, "select_devices", lambda *_, **__: devices)
    with pytest.raises(SystemExit, match="No matching device found"):
        command.main()


def test_only_the_documented_cases_run():
    app = App.__new__(App)
    app.job = {"pattern": None, "documented": True, "title": "a"}
    results = run_cases(app, [("native end to end: simple hook", dict), ("native: only for developers", dict)], lambda result: result["name"])
    assert results == [{"name": "native end to end: simple hook"}]


def test_only_one_benchmark_at_a_time_measures_on_a_machine(tmp_path, monkeypatch):
    monkeypatch.setattr(_benchmark.tempfile, "gettempdir", lambda: str(tmp_path))
    log: list[str] = []

    def work(machine: str, name: str) -> None:
        with _benchmark.alone_on(machine):
            log.append(f"{name} starts")
            time.sleep(0.05)
            log.append(f"{name} ends")

    with ThreadPoolExecutor() as pool:
        for work_on in [("desktop", "a"), ("desktop", "b")]:
            pool.submit(work, *work_on)
    first, second = log[0][0], log[2][0]
    assert log == [f"{first} starts", f"{first} ends", f"{second} starts", f"{second} ends"]

    # Another machine doesn't wait.
    with _benchmark.alone_on("desktop"):
        work("phone", "c")
    assert log[-1] == "c ends"
