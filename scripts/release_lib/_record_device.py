"""Records the examples on one device, with what the integration tests use to start an app and to press "Start".

It runs in a process per device, as `conftest` reads the device from the environment when it is imported.
"""

from __future__ import annotations

import importlib
import os
import sys
import time
from pathlib import Path
from typing import Any

import pytest
from device_lib._device import ROOT

from release_lib._example_runs import EXAMPLES, Run

EVENTS = "output.ndjson"


class Recorder:
    def __init__(self, platform: str):
        sys.path.insert(0, str(ROOT / "tests" / "host" / "integration"))
        self.app = importlib.import_module("conftest")
        self.platform = platform
        self.drivers: dict[str, Any] = {}
        self.active_apps: dict[str, str] = {}

    def record(self, run: Run, root: Path, folder: Path) -> None:
        folder.mkdir(parents=True, exist_ok=True)
        for name in (EVENTS, self.app.FROOKY_LOG_NAME):
            (folder / name).unlink(missing_ok=True)
        app, platform = self.app, self.platform
        bundle_id = app._app_bundle_id(run.app, platform)
        driver = app._driver_with_app_stopped(platform, self.drivers, self.active_apps, bundle_id)
        target = ["-f", bundle_id] if run.spawn else self.attach_args(driver, bundle_id)
        script = app._user_script_args([root / run.script] if run.script else [])
        hook_files = [str(root / EXAMPLES / example) for example in run.examples]
        process, chunks, pump = app._start_frooky([*app._frooky_device_args(platform), *target, "-v", *script, "-o", str(folder / EVENTS), *hook_files], folder)
        try:
            app._wait_for_frooky(process, chunks)
            if run.spawn:
                app._wait_for_spawned_app(driver, platform, bundle_id, process, chunks)
            if run.crashes:
                app._tap_start_until_app_ends(driver, app._start_button(platform, bundle_id), process, chunks)
            else:
                app._run_mastg_test(driver, platform, bundle_id, process, chunks)
        finally:
            app._stop_frooky(process)
        if run.crashes:
            pump.join(timeout=app.FROOKY_STOP_TIMEOUT)
        else:
            app._finish_frooky(process, chunks, pump)

    def attach_args(self, driver: Any, bundle_id: str) -> list[str]:
        """Starts the app, which is stopped."""
        app, platform = self.app, self.platform
        pid = app._start_android_app(bundle_id) if platform == "android" else app._launch_ios_app_once(driver, bundle_id, app.APP_LAUNCH_ATTEMPT_TIMEOUT)
        return app._frooky_attach_args(platform, pid)

    def close(self) -> None:
        for driver in self.drivers.values():
            self.app._stop_apps(driver, self.platform, self.active_apps.get(self.platform), None)
            driver.quit()


def record_all(job: dict[str, Any]) -> list[str | None]:
    """The error of each recording, in the order of the job."""
    recorder = Recorder(job["platform"])
    errors: list[str | None] = []
    try:
        for recording in job["recordings"]:
            run = Run(**recording["run"])
            # frooky and the agent of this version, with the packages of the working tree.
            os.environ["PYTHONPATH"] = recording["root"]
            started = time.monotonic()
            error = None
            try:
                recorder.record(run, Path(recording["root"]), Path(recording["folder"]))
            # `pytest.fail()` of the helpers raises no Exception.
            except (Exception, pytest.fail.Exception) as err:
                error = f"{type(err).__name__}: {err}".splitlines()[0]
            errors.append(error)
            print(f"{recording['title']}, {len(run.examples)} examples, {time.monotonic() - started:.0f} s{f', FAILED: {error}' if error else ''}", file=sys.stderr, flush=True)
    finally:
        recorder.close()
    return errors
