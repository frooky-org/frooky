"""What the benchmark scripts share: the target app with the benchmark script, and one worker process per device."""

from __future__ import annotations

import argparse
import contextlib
import fcntl
import hashlib
import json
import subprocess
import sys
import tempfile
import threading
import time
from collections import defaultdict
from collections.abc import Callable, Iterable, Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import frida
from device_lib._appium import appium_restart_app
from device_lib._device import AGENT_DIR, DEFAULT_IOS_BUNDLE_ID, ROOT, Device
from device_lib._device_selection import add_common_args, add_selection_args, apply_adb_host, ready_appium_url, select_devices
from device_lib._frida_gadget import add_gadget_device

ANDROID_APP = "value_passing_native.frooky.target.app"
APP_START_SECONDS = 3
STOP_TIMEOUT = 10
LOCAL_MACHINE = "local"
APP_GONE = (frida.InvalidOperationError, frida.ProcessNotFoundError, frida.TransportError)


class AppHangs(Exception):
    pass


def compile_benchmark(platform: str) -> Path:
    bundle = AGENT_DIR / "dist" / f"benchmark-{platform}.js"
    cli = AGENT_DIR / "node_modules" / "frida-compile" / "dist" / "cli.js"
    bundle.parent.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=bundle.parent) as folder:
        # Another benchmark that runs can read the same bundle.
        unfinished = Path(folder) / bundle.name
        subprocess.run(["node", str(cli), f"scripts/benchmarks/{platform}.ts", "-o", str(unfinished), "-c", "-S"], cwd=AGENT_DIR, check=True)
        unfinished.replace(bundle)
    return bundle


class App:
    """The target app with the benchmark script, started again after a case that ended it."""

    def __init__(self, job: dict[str, Any]):
        self.job = job
        self.pid: int | None = None
        self.start()

    def start(self) -> None:
        job = self.job
        if job["frida_host"]:
            if job["appium_url"]:
                appium_restart_app(job["appium_url"], Device(**job["device"]), job["app"])
            device = add_gadget_device(job["frida_host"])
            self.session = device.attach(job["frida_target"])
        else:
            device = frida.get_device(job["serial"], timeout=10)
            self.pid = device.spawn(job["app"])
            self.session = device.attach(self.pid)
            device.resume(self.pid)
            time.sleep(APP_START_SECONDS)
        self.frida_device = device
        self.script = self.load_script()
        self.exports = self.script.exports_sync

    def load_script(self) -> frida.Script:
        script = self.session.create_script(Path(self.job["bundle"]).read_text(encoding="utf-8"), runtime=self.job.get("runtime", "qjs"))
        script.on("message", lambda message, _: print(message.get("stack", message["description"]), file=sys.stderr) if message["type"] == "error" else None)
        script.load()
        if self.job.get("without_cmodule"):
            script.exports_sync.disable_c_module()
        return script

    def stop(self) -> None:
        try:
            if self.pid is None:
                self.session.detach()
            else:
                self.frida_device.kill(self.pid)
        except APP_GONE:
            pass

    def restart(self) -> None:
        self.stop()
        self.start()

    @contextmanager
    def detached_after(self, seconds: float) -> Iterator[None]:
        timer = threading.Timer(seconds, self.session.detach)
        timer.start()
        try:
            yield
        finally:
            timer.cancel()


def with_timeout(run: Callable[[], Any], seconds: float) -> Any:
    """A call into an app that hangs may never return, also not after detaching, so it runs on a thread that can be left behind."""
    outcome: dict[str, Any] = {}

    def target() -> None:
        try:
            outcome["result"] = run()
        except Exception as err:
            outcome["error"] = err

    thread = threading.Thread(target=target, daemon=True)
    thread.start()
    thread.join(seconds)
    if thread.is_alive():
        raise AppHangs(f"no result after {seconds:g} s, the app hangs")
    if "error" in outcome:
        raise outcome["error"]
    return outcome["result"]


def restart(app: App) -> None:
    with contextlib.suppress(AppHangs):
        with_timeout(app.stop, STOP_TIMEOUT)
    app.start()


Case = tuple[str, Callable[[], dict[str, Any]]]


def run_cases(app: App, cases: Iterable[Case], describe: Callable[[dict[str, Any]], str] | None, restart: Callable[[], None] | None = None) -> list[dict[str, Any]]:
    """The result of each case the user asked for, in order. A case that ended the app gets an error, and the others go on in a new app."""
    pattern = (app.job["pattern"] or "").lower()
    results = []
    for name, run in cases:
        if pattern not in name.lower():
            continue
        try:
            results.append({**run(), "name": name})
        except frida.core.RPCException as err:
            results.append({"name": name, "error": str(err).splitlines()[0]})
        except APP_GONE as err:
            results.append({"name": name, "error": f"the app ended: {err}"})
            (restart or app.restart)()
        except AppHangs as err:
            results.append({"name": name, "error": str(err)})
            (restart or app.restart)()
        if describe:
            print(f"{app.job['title']}: {describe(results[-1])}", file=sys.stderr, flush=True)
    return results


def job_of(device: Device, args: argparse.Namespace, bundle: Path) -> dict[str, Any]:
    gadget = device.frida_mode == "gadget"
    return {
        "title": device.title(),
        "device": vars(device),
        "app": device.bundle_id or (DEFAULT_IOS_BUNDLE_ID if device.platform == "ios" else ANDROID_APP),
        "serial": device.serial,
        "frida_host": device.frida_host if gadget else None,
        "frida_target": device.frida_target or "Gadget",
        "appium_url": ready_appium_url(args, device) if gadget else "",
        "bundle": str(bundle),
        "pattern": args.pattern,
    }


def _run_in_worker(script: str, command: str, device: Device, job: dict[str, Any]) -> dict[str, Any] | None:
    # One process per device, because frida uses one adb server per process.
    process = subprocess.run([sys.executable, str(ROOT / "scripts" / script), command, "--worker", json.dumps(job)], env=device.env(), stdout=subprocess.PIPE, text=True)
    return json.loads(process.stdout) if process.returncode == 0 else None


def run_as_worker(run_worker: Callable[[dict[str, Any]], dict[str, Any]]) -> bool:
    if sys.argv[1:2] != ["--worker"]:
        return False
    print(json.dumps(run_worker(json.loads(sys.argv[2]))))
    return True


def machine_of(device: Device) -> str:
    address = device.adb_server or device.frida_host
    return address.rsplit(":", 1)[0] if address else LOCAL_MACHINE


@contextmanager
def _locked(name: str, mode: int) -> Iterator[None]:
    """Also between processes."""
    digest = hashlib.sha256(name.encode()).hexdigest()[:12]
    with (Path(tempfile.gettempdir()) / f"frooky-benchmark-{digest}.lock").open("w") as file:
        fcntl.flock(file, mode)
        yield


@contextmanager
def alone_on(machine: str) -> Iterator[None]:
    """For a benchmark: waits until no other one and no stability test runs on this machine, as they would slow it down."""
    with _locked(machine, fcntl.LOCK_EX):
        yield


@contextmanager
def next_to_others(device: Device) -> Iterator[None]:
    """For a stability test: only waits until its device is free, and until no benchmark runs on the machine of the device and on this one, where frooky runs."""
    with _locked(f"device {device.id}", fcntl.LOCK_EX), _locked(machine_of(device), fcntl.LOCK_SH), _locked(LOCAL_MACHINE, fcntl.LOCK_SH):
        yield


def by_machine(devices: Iterable[Device]) -> list[list[Device]]:
    """Devices on the same machine would slow each other down, so only the groups run in parallel."""
    groups: dict[str, list[Device]] = defaultdict(list)
    for device in devices:
        groups[machine_of(device)].append(device)
    return list(groups.values())


def write_reports(output: Path | None, reports: list[dict[str, Any]]) -> None:
    if output:
        output.parent.mkdir(parents=True, exist_ok=True)
        # `benchmark.py tables` reads the file while the benchmark goes on.
        unfinished = output.with_suffix(".tmp")
        unfinished.write_text(json.dumps(reports, indent=2) + "\n", encoding="utf-8")
        unfinished.replace(output)


def measure_devices(devices: list[Device], run: Callable[[Device], dict[str, Any] | None], output: Path | None, first_reports: Iterable[dict[str, Any]] = (), *, needs_quiet: bool = True) -> list[dict[str, Any]]:
    """The reports of the devices, in their order. The output file gets each of them as soon as its device is done. Without `needs_quiet`, all devices run at the same time."""
    by_device: dict[str, dict[str, Any]] = {}
    lock = threading.Lock()

    def finished_reports() -> list[dict[str, Any]]:
        return [by_device[device.id] for device in devices if device.id in by_device]

    def run_group(group: list[Device]) -> None:
        for device in group:
            try:
                with alone_on(machine_of(device)) if needs_quiet else next_to_others(device):
                    report = run(device)
            # A device that fails must not hide the results of the others.
            except Exception as err:
                print(f"{device.title()}: {type(err).__name__}: {err}", file=sys.stderr, flush=True)
                continue
            if report:
                with lock:
                    by_device[device.id] = report
                    write_reports(output, [*first_reports, *finished_reports()])

    groups = by_machine(devices) if needs_quiet else [[device] for device in devices]
    with ThreadPoolExecutor(max_workers=max(1, len(groups))) as pool:
        list(pool.map(run_group, groups))
    return finished_reports()


def measure(command: str, args: argparse.Namespace, bundle_name: str = "{platform}", first_reports: Iterable[dict[str, Any]] = (), script: str = "benchmark.py", **job_options: Any) -> tuple[list[dict[str, Any]], bool]:
    """The reports of the selected devices, and whether every device has one."""
    apply_adb_host(args.adb_host)
    devices = select_devices(args, default_all=False)
    if job_options.get("runtime") == "v8" and any(device.kind == "simulator" for device in devices):
        print("Without the iOS Simulator, where V8 doesn't work", file=sys.stderr)
        devices = [device for device in devices if device.kind != "simulator"]
    if not devices:
        sys.exit("No matching device found (run `uv run scripts/devices.py list`)")
    bundles = {platform: compile_benchmark(bundle_name.format(platform=platform)) for platform in sorted({device.platform for device in devices})}
    reports = measure_devices(devices, lambda device: _run_in_worker(script, command, device, job_of(device, args, bundles[device.platform]) | job_options), args.output, first_reports, needs_quiet=script == "benchmark.py")
    return reports, len(reports) == len(devices)


def device_table(reports: list[dict[str, Any]], title: str, unit: str, cell: Callable[[dict[str, Any]], str]) -> str:
    names = list(dict.fromkeys(result["name"] for report in reports for result in report["results"]))
    by_name = [{result["name"]: result for result in report["results"]} for report in reports]
    lines = [f"| {title} | " + " | ".join(f"{report['device']} ({unit})" for report in reports) + " |", "| --- |" + " ---: |" * len(reports)]
    lines += [f"| {name} | " + " | ".join(cell(results[name]) if name in results else "-" for results in by_name) + " |" for name in names]
    return "\n".join(lines)


def benchmark_parser(description: str | None, *, case_example: str) -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=description)
    add_common_args(parser)
    add_selection_args(parser, allow_all=True)
    parser.add_argument("-k", dest="pattern", help=f"Only run the cases whose name contains this text, e.g. {case_example}")
    parser.add_argument("-o", "--output", type=Path, help="Write every measurement to this JSON file")
    return parser
