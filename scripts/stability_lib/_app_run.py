"""Runs frooky on a target app, while a script in the app calls its test function again and again."""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
from collections.abc import Callable
from contextlib import suppress
from pathlib import Path
from typing import TYPE_CHECKING, Any

from benchmark_lib._benchmark import measure_devices
from device_lib._device import AGENT_DIR, ROOT, Device
from device_lib._device_selection import add_common_args, add_selection_args, apply_adb_host, ready_appium_urls, select_devices
from device_lib._device_tests import _integration_env

if TYPE_CHECKING:
    from release_lib._record_device import Recorder

MEMORY = re.compile(r"MEMORY (\{[^}]*\})")
# Less than the timeout of an Appium session without a command.
KEEP_ALIVE_SECONDS = 240
SAMPLE_TIMEOUT = 60


class AppRun:
    def __init__(self, recorder: Recorder, app: str, hook_files: list[Path], folder: Path, options: tuple[str, ...] = ()):
        self.recorder, self.app, self.hook_files, self.folder, self.options = recorder, app, hook_files, folder, options
        self.output = folder / "output.ndjson"
        self.samples: list[dict[str, Any]] = []

    def __enter__(self) -> AppRun:
        helpers, platform = self.recorder.app, self.recorder.platform
        self.folder.mkdir(parents=True, exist_ok=True)
        for file in (self.output, self.folder / helpers.FROOKY_LOG_NAME):
            file.unlink(missing_ok=True)
        bundle_id = helpers._app_bundle_id(self.app, platform)
        self.driver = helpers._driver_with_app_stopped(platform, self.recorder.drivers, self.recorder.active_apps, bundle_id)
        target = self.recorder.attach_args(self.driver, bundle_id)
        script = AGENT_DIR / "scripts" / "stability" / f"{platform}.ts"
        args = [*helpers._frooky_device_args(platform), *target, "-v", "-l", str(script), "-o", str(self.output), *self.options, *map(str, self.hook_files)]
        self.process, self.chunks, self.pump = helpers._start_frooky(args, self.folder)
        self.kept_alive = time.monotonic()
        try:
            helpers._wait_for_frooky(self.process, self.chunks)
        except BaseException:
            helpers._stop_frooky(self.process)
            raise
        return self

    def __exit__(self, *_: object) -> None:
        self.recorder.app._stop_frooky(self.process)

    @property
    def log(self) -> str:
        return "".join(self.chunks)

    def check_alive(self) -> None:
        """Also reads the samples of the memory since the last call."""
        if self.process.poll() is not None:
            raise RuntimeError(f"frooky ended with {self.process.returncode}: {self.log[-1500:]}")
        for sample in MEMORY.findall(self.log)[len(self.samples) :]:
            memory = json.loads(sample)
            self.samples.append({"count": memory.pop("calls"), "memory": memory | {"host": self.host_memory()}})
        if time.monotonic() - self.kept_alive > KEEP_ALIVE_SECONDS:
            self.kept_alive = time.monotonic()
            with suppress(Exception):
                self.driver.get_window_size()

    def host_memory(self) -> int:
        return 1024 * int(subprocess.run(["ps", "-o", "rss=", "-p", str(self.process.pid)], capture_output=True, text=True, check=True).stdout)

    def wait_for(self, condition: Callable[[], bool], what: str, timeout: float) -> None:
        deadline = time.monotonic() + timeout
        while not condition():
            self.check_alive()
            if time.monotonic() > deadline:
                raise RuntimeError(f"{what} within {timeout:g} s: {self.log[-1500:]}")
            time.sleep(0.02)

    def next_sample(self) -> dict[str, Any]:
        seen = len(self.samples)
        self.wait_for(lambda: len(self.samples) > seen, "the app reported no memory", SAMPLE_TIMEOUT)
        return self.samples[-1]

    def finish(self) -> list[str]:
        """What went wrong at the end."""
        if not self.recorder.app._stop_frooky(self.process):
            return ["frooky didn't stop after Ctrl+C"]
        self.pump.join(timeout=self.recorder.app.FROOKY_STOP_TIMEOUT)
        return [f"frooky ended with {self.process.returncode}"] if self.process.returncode else []


def run_as_app_worker(run: Callable[[Recorder, dict[str, Any]], dict[str, Any]]) -> bool:
    """The helpers of the integration tests read the device from the environment when they are imported, so each device has a process."""
    if sys.argv[1:] != ["--worker"]:
        return False
    from pytest import fail
    from release_lib._record_device import Recorder

    job = json.load(sys.stdin)
    recorder = Recorder(job["platform"])
    results = []
    try:
        for each in job["runs"]:
            try:
                result = run(recorder, each)
            # `pytest.fail()` of the helpers raises no Exception.
            except (Exception, fail.Exception) as err:
                result = {"samples": [], "problems": [f"{type(err).__name__}: {err}"]}
            results.append({"name": each["name"], **result})
            print(f"{job['title']}: {describe(results[-1])}", file=sys.stderr, flush=True)
    finally:
        with suppress(Exception, fail.Exception):
            recorder.close()
    print(json.dumps({"device": job["title"], "results": results}))
    return True


def describe(result: dict[str, Any]) -> str:
    return f"{result['name']}: {'; '.join(result['problems']) or 'passed'}"


def app_run_parser(description: str | None, default_minutes: float) -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=description)
    add_common_args(parser)
    add_selection_args(parser, allow_all=True)
    parser.add_argument("-k", dest="pattern", default="", help="Only the runs whose name contains this text, e.g. java")
    parser.add_argument("-m", "--minutes", type=float, default=default_minutes, help=f"Minutes per run (default: {default_minutes:g})")
    parser.add_argument("-o", "--output", type=Path, default=ROOT / "results" / "stability", metavar="FOLDER", help="Folder for the events, the logs and the memory (default: results/stability)")
    return parser


def run_on_devices(command: str, args: argparse.Namespace, runs_of: Callable[[Device], list[dict[str, Any]]]) -> list[dict[str, Any]] | None:
    """The reports, or None if a device has none."""
    apply_adb_host(args.adb_host)
    devices = select_devices(args, default_all=False)
    if not devices:
        sys.exit("No matching device found (run `uv run scripts/devices.py list`)")
    urls, problems = ready_appium_urls(args, devices)
    for device_id, problem in problems.items():
        print(f"{device_id}: {problem}", file=sys.stderr)

    output = args.output.resolve()

    def run(device: Device) -> dict[str, Any] | None:
        runs = [{**each, "folder": str(output / device.id / command / each["name"]), "minutes": args.minutes} for each in runs_of(device) if args.pattern.lower() in each["name"].lower()]
        # The helpers of the integration tests start `frooky` from the PATH, and a wide terminal wraps no line of the log.
        env = _integration_env(device, urls[device.id]) | {"COLUMNS": "1000"}
        env["PATH"] = f"{Path(sys.executable).parent}{os.pathsep}{env['PATH']}"
        job = json.dumps({"platform": device.platform, "title": device.title(), "runs": runs})
        process = subprocess.run([sys.executable, str(ROOT / "scripts" / "stability.py"), command, "--worker"], env=env, input=job, stdout=subprocess.PIPE, text=True)
        return json.loads(process.stdout) if process.returncode == 0 else None

    reports = measure_devices([device for device in devices if device.id in urls], run, output / f"{command}.json", needs_quiet=False)
    return reports if len(reports) == len(devices) else None
