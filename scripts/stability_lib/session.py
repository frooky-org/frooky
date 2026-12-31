"""Record the examples while the app calls the hooked functions for a long time, and check that neither frooky nor the app needs more and more memory (docs/develop.md)."""

from __future__ import annotations

import time
from pathlib import Path
from typing import TYPE_CHECKING, Any

from device_lib._device import ROOT, Device
from record_examples import all_examples
from release_lib._example_runs import EXAMPLES, plan_runs

from stability_lib._app_run import AppRun, app_run_parser, describe, run_as_app_worker, run_on_devices
from stability_lib._memory import growth_during, memory_table

if TYPE_CHECKING:
    from release_lib._record_device import Recorder

MINUTES = 5
# Of the test function, which calls each hooked function of all examples.
MAX_BYTES_PER_CALL = 300
LEFT_OUT = {
    "android/java/01_basic_hooking/04_custom_class_loaders.yaml": "each call creates a class loader, whose hooks frooky keeps for the next calls of its classes",
    "android/native/02_parameters_and_return_values/04_exceptions.yaml": "Frida keeps some memory for each exception that leaves a hooked function, until its thread ends",
    "ios/objc/02_parameters_and_return_values/04_exceptions.yaml": "Frida keeps some memory for each exception that leaves a hooked function, until its thread ends",
}
# Its test function has no symbol.
APPS_LEFT_OUT = ("value-passing-release",)


def runs_of(device: Device) -> list[dict[str, Any]]:
    examples = [name for name in all_examples(ROOT, "") if name.startswith(f"{device.platform}/") and name not in LEFT_OUT]
    runs, _ = plan_runs(examples, device, ROOT)
    return [{"name": run.name, "app": run.app, "hook_files": [str(ROOT / EXAMPLES / name) for name in run.examples]} for run in runs if run.shared and run.name == run.app and run.app not in APPS_LEFT_OUT]


def run_session(recorder: Recorder, job: dict[str, Any]) -> dict[str, Any]:
    with AppRun(recorder, job["app"], [Path(file) for file in job["hook_files"]], Path(job["folder"])) as run:
        try:
            deadline = time.monotonic() + job["minutes"] * 60
            while time.monotonic() < deadline:
                run.next_sample()
            problems = [*memory_problems(run.samples), *run.finish()]
        except RuntimeError as err:
            problems = [str(err)]
        # An hour can write several GB.
        run.output.unlink(missing_ok=True)
        return {"samples": run.samples, "problems": problems}


def memory_problems(samples: list[dict[str, Any]]) -> list[str]:
    if samples[-1]["count"] == samples[len(samples) // 2]["count"]:
        return [f"the app stopped calling its test function after {samples[-1]['count']} calls"]
    leak = growth_during(samples, "call of the test function", MAX_BYTES_PER_CALL)
    return [leak] if leak else []


def main() -> int:
    if run_as_app_worker(run_session):
        return 0
    args = app_run_parser(__doc__, MINUTES).parse_args()
    reports = run_on_devices("session", args, runs_of)
    for report in reports or []:
        for result in report["results"]:
            print(f"\n{report['device']}: {describe(result)}")
            if result["samples"]:
                print(memory_table(result["samples"], "Calls of the test function"))
    return 0 if reports and not any(result["problems"] for report in reports for result in report["results"]) else 1
