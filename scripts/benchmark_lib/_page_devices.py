"""Which devices `benchmark.py tables --measure` measures, and the stability tests that follow."""

from __future__ import annotations

import json
import subprocess
import sys
from collections.abc import Callable, Iterable
from pathlib import Path

from device_lib._device import ROOT, Device
from device_lib._device_selection import select_devices, split_unreachable

from benchmark_lib._benchmark import benchmark_parser, by_machine

ARCHITECTURES = {"x86_64": "x86_64", "arm64-v8a": "ARM64"}


def options_of(devices: Iterable[str]) -> list[str]:
    return [option for device in devices for option in ("-d", device)]


def available_devices(requested: list[str] | None) -> list[Device]:
    args = benchmark_parser(None, case_example="").parse_args(options_of(requested) if requested else ["-a"])
    return split_unreachable(select_devices(args, default_all=False))[0]


def column_of(device: Device) -> str:
    if device.platform == "ios":
        return "iOS Simulator" if device.kind == "simulator" else "iPhone"
    return f"API {device.api_level} {ARCHITECTURES.get(device.arch, device.arch)}"


def one_per_column(devices: Iterable[Device], columns: set[str]) -> list[Device]:
    """The others of a column would only replace the numbers of the first one."""
    by_column: dict[str, Device] = {}
    for device in devices:
        by_column.setdefault(column_of(device), device)
    return [device for column, device in by_column.items() if column in columns]


class StabilityTests:
    """Start on each computer once its benchmarks are done, so that it doesn't wait for a slower one."""

    def __init__(self, devices: list[Device], measured: list[Device]):
        ids = {device.id for device in measured}
        self.waiting = [([device.id for device in group], {device.id for device in group} & ids) for group in by_machine(devices)]
        self.running: list[subprocess.Popen[bytes]] = []

    def start_after(self, files: list[Path], benchmarks: int) -> None:
        """On each computer whose measured devices are in the files of all benchmarks."""
        reported = [{report["device"].split()[0] for report in json.loads(file.read_text(encoding="utf-8"))} for file in files]
        done = set.intersection(*reported) if len(reported) == benchmarks else set()
        self._start(lambda measured: measured <= done)

    def finish(self) -> bool:
        """Whether all tests passed. Also starts those of a computer with a benchmark that failed."""
        self._start(lambda _: True)
        exit_codes = [process.wait() for process in self.running]
        return not any(exit_codes)

    def _start(self, is_free: Callable[[set[str]], bool]) -> None:
        for group in [group for group in self.waiting if is_free(group[1])]:
            self.waiting.remove(group)
            print(f"Starting the stability tests of {', '.join(group[0])}", flush=True)
            self.running.append(subprocess.Popen([sys.executable, str(ROOT / "scripts" / "stability.py"), "all", *options_of(group[0])], cwd=ROOT))
