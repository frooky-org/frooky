from __future__ import annotations

import importlib.util
import json
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "scripts"))

import benchmark
import stability
from benchmark_lib import _benchmark, hooks
from benchmark_lib._benchmark import AppHangs, measure_devices, with_timeout, write_reports
from device_lib._device import Device

DEVICES = [Device(id=name, platform="android", kind="emulator", frida_mode="server") for name in ("a", "b", "c")]


# Or a test would wait for a benchmark that runs on this machine.
@pytest.fixture(autouse=True)
def _own_locks(tmp_path_factory, monkeypatch):
    folder = str(tmp_path_factory.mktemp("locks"))
    monkeypatch.setattr(_benchmark.tempfile, "gettempdir", lambda: folder)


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


@pytest.mark.parametrize(("script", "folder"), [(benchmark, "benchmark_lib"), (stability, "stability_lib")])
def test_every_command_has_a_module(script, folder):
    assert [command for command in script.COMMANDS if importlib.util.find_spec(f"{folder}.{command}") is None] == []


def test_a_run_without_a_device_fails(monkeypatch):
    monkeypatch.setattr(sys, "argv", ["benchmark.py"])
    monkeypatch.setattr(_benchmark, "select_devices", lambda *_, **__: [])
    with pytest.raises(SystemExit, match="No matching device found"):
        hooks.main()


def test_a_benchmark_is_compiled_without_a_built_agent(tmp_path, monkeypatch):
    monkeypatch.setattr(_benchmark, "AGENT_DIR", tmp_path)
    monkeypatch.setattr(_benchmark.subprocess, "run", lambda command, **_: Path(command[command.index("-o") + 1]).write_text("script"))

    bundle = _benchmark.compile_benchmark("android")

    assert (bundle, bundle.read_text()) == (tmp_path / "dist" / "benchmark-android.js", "script")


def test_only_one_benchmark_at_a_time_measures_on_a_machine():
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


def test_stability_tests_run_on_all_devices_of_a_machine_at_the_same_time():
    together = threading.Barrier(len(DEVICES), timeout=10)

    def run(device: Device) -> dict:
        together.wait()
        return {"device": device.id}

    assert [report["device"] for report in measure_devices(DEVICES, run, None, needs_quiet=False)] == ["a", "b", "c"]


@pytest.mark.parametrize("busy", ["desktop", _benchmark.LOCAL_MACHINE])
def test_no_stability_test_runs_next_to_a_benchmark(busy):
    """On the machine of its device or on this one, which runs frooky."""
    device = Device(id="remote", platform="android", kind="emulator", frida_mode="server", adb_server="desktop:5037")
    log: list[str] = []

    def test_stability() -> None:
        with _benchmark.next_to_others(device):
            log.append("stability test")

    with ThreadPoolExecutor() as pool:
        with _benchmark.alone_on(busy):
            test = pool.submit(test_stability)
            time.sleep(0.05)
            log.append("benchmark ends")
        test.result()
    assert log == ["benchmark ends", "stability test"]


def test_two_stability_tests_never_share_a_device():
    log: list[str] = []

    def test_stability(name: str) -> None:
        with _benchmark.next_to_others(DEVICES[0]):
            log.append(name)
            time.sleep(0.05)
            log.append(name)

    with ThreadPoolExecutor() as pool:
        list(pool.map(test_stability, ["session", "watch"]))
    assert log[0] == log[1] and log[2] == log[3]


def test_with_timeout_returns_the_result_or_raises_the_error():
    assert with_timeout(lambda: 1, 5) == 1
    with pytest.raises(ZeroDivisionError):
        with_timeout(lambda: 1 / 0, 5)


def test_with_timeout_leaves_a_call_that_never_returns():
    with pytest.raises(AppHangs, match=r"no result after 0\.01 s"):
        with_timeout(threading.Event().wait, 0.01)
