from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "scripts"))

from benchmark_lib import _page_devices, tables
from benchmark_lib._page_devices import StabilityTests, column_of, one_per_column
from device_lib._device import Device
from stability_lib import all as all_tests


def android(name: str, api_level: str = "36", arch: str = "x86_64", adb_server: str | None = None) -> Device:
    return Device(id=name, platform="android", kind="emulator", frida_mode="server", api_level=api_level, arch=arch, adb_server=adb_server)


PC, OTHER_PC = android("pc"), android("other-pc")
MAC, OTHER_MAC = (android(name, arch="arm64-v8a", adb_server="mac:5037") for name in ("mac", "other-mac"))
SIMULATOR = Device(id="simulator", platform="ios", kind="simulator", frida_mode="gadget", frida_host="mac:27042")
IPHONE = Device(id="iphone", platform="ios", kind="device", frida_mode="gadget", frida_host="iphone:27042")
DEVICES = [PC, OTHER_PC, MAC, OTHER_MAC, SIMULATOR, IPHONE]


@pytest.fixture
def started(monkeypatch) -> list[list[str]]:
    """The commands that were started. Those of a device called `fails` fail."""
    commands: list[list[str]] = []

    class Process:
        def __init__(self, command, **_):
            self.command = command[1:]
            commands.append([Path(self.command[0]).name, *self.command[1:]])

        def wait(self):
            return int("fails" in self.command)

    monkeypatch.setattr(_page_devices.subprocess, "Popen", Process)
    return commands


def test_only_the_first_device_of_each_column_of_the_page_is_measured():
    assert [column_of(device) for device in DEVICES] == ["API 36 x86_64", "API 36 x86_64", "API 36 ARM64", "API 36 ARM64", "iOS Simulator", "iPhone"]
    columns = {"API 36 x86_64", "API 36 ARM64", "iPhone", "API 35 ARM64"}
    assert one_per_column(DEVICES, columns) == [PC, MAC, IPHONE]


def test_every_column_of_the_page_can_have_a_device():
    devices = [android("a", api, arch) for api in ("35", "36") for arch in ("x86_64", "arm64-v8a")]
    assert {column_of(device) for device in [*devices, SIMULATOR, IPHONE]} == tables.page_columns(tables.read_pages())


def test_the_stability_tests_of_a_computer_start_once_all_of_its_benchmarks_are_done(tmp_path, started):
    files = [tmp_path / name for name in ("hooks.json", "install.json")]

    def finish(*devices: list[str]) -> None:
        for file, names in zip(files, devices, strict=False):
            file.write_text(json.dumps([{"device": f"{name} (Android 16, API 36)"} for name in names]))
        tests.start_after([file for file in files if file.exists()], len(files))

    tests = StabilityTests(DEVICES, [PC, MAC, SIMULATOR, IPHONE])
    finish(["iphone", "pc"])
    finish(["iphone", "pc", "mac"], ["host", "iphone", "mac"])
    assert started == [["stability.py", "all", "-d", "iphone"]]
    finish(["iphone", "pc", "mac"], ["host", "iphone", "mac", "pc"])
    assert started[1:] == [["stability.py", "all", "-d", "pc", "-d", "other-pc"]]
    # A benchmark of the Simulator has failed.
    assert tests.finish()
    assert started[2:] == [["stability.py", "all", "-d", "mac", "-d", "other-mac", "-d", "simulator"]]


def test_a_failed_stability_test_fails_the_whole_run(started):
    tests = StabilityTests([android("fails"), IPHONE], [IPHONE])
    assert not tests.finish()
    assert len(started) == 2


@pytest.mark.parametrize(("device", "commands"), [(PC, ["session", "watch", "load", "start"]), (IPHONE, ["session", "watch", "load"])])
def test_all_stability_tests_run_at_the_same_time(monkeypatch, capsys, started, device, commands):
    monkeypatch.setattr(all_tests, "select_devices", lambda *_, **__: [device])
    monkeypatch.setattr(sys, "argv", ["stability.py all", "-d", device.id])
    assert all_tests.main() == 0
    assert started == [["stability.py", command, "-d", device.id] for command in commands]
    monkeypatch.setattr(sys, "argv", ["stability.py all", "-d", "fails"])
    assert all_tests.main() == 1
    assert f"FAILED: {', '.join(commands)}" in capsys.readouterr().out
