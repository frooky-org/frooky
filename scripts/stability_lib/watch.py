"""Change a hook file again and again with --watch while the app calls the hooked functions, and check that each version records exactly what it should (docs/develop.md)."""

from __future__ import annotations

import json
import random
import time
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any

from device_lib._device import Device

from stability_lib._app_run import AppRun, app_run_parser, describe, run_as_app_worker, run_on_devices
from stability_lib._memory import growth_during, memory_table

if TYPE_CHECKING:
    from release_lib._record_device import Recorder

MINUTES = 3
CHANGE_TIMEOUT = 15
# For the events of the version before, which are still in the queue of the app.
ARRIVAL_SECONDS = 0.5
RECORD_SECONDS = 1.0
# The app can be between two calls of its test function when a version starts or ends.
MAX_DIFFERENCE = 2
# About 30 KB stay on iOS, almost nothing on Android.
MAX_BYTES_PER_CHANGE = 50_000
MAX_SHOWN = 10
MISTAKE = "    hooks: [\n"


@dataclass
class Version:
    hook_file: str
    # The test function calls each of them once.
    functions: frozenset[str]
    is_valid: bool = True


def java_hooks(*methods: str) -> str:
    return f"  - javaClass: org.owasp.mastestapp.MastgTest\n    hooks: [{', '.join(methods)}]\n"


def native_hooks(*types: str) -> str:
    return "  - module: libreceiveFundamentalValue.so\n    hooks:\n" + "".join(f"      - {{ symbol: receive_{name}, params: [[{name}, minValue], [{name}, maxValue]], returns: {name} }}\n" for name in types)


def objc_hooks(*selectors: str) -> str:
    return "  - objcClass: MastgObjcTest\n    hooks:\n" + "".join(f'      - "{selector}"\n' for selector in selectors)


SWIFT_HOOKS = "  - swiftType: MASTestApp.MastgSwiftService\n    hooks:\n      - token()\n"
DIGEST_HOOKS = "  - module: libcommonCrypto.dylib\n    settings: { callerFilter: { startsWith: MASTestApp } }\n    hooks: [CC_SHA256]\n"


def versions_of(kept: str, function: str, other: str, *others: str) -> list[Version]:
    """`kept` is the hook of `function` that each version has."""
    first, both = Version(kept, frozenset([function])), Version(other, frozenset([function, *others]))
    return [both, first, Version(kept + MISTAKE, frozenset([function]), is_valid=False)]


VERSIONS = {
    # Android compiles short methods into their callers, where no hook sees them, so all of these are long.
    "java": ("value-passing-java", versions_of(java_hooks("mastgTest"), "mastgTest", java_hooks("mastgTest", "openWallet", "useCryptoTypes"), "openWallet", "useCryptoTypes")),
    "native": ("value-passing-native", versions_of(native_hooks("int"), "receive_int", native_hooks("int", "short", "long"), "receive_short", "receive_long")),
    "ios": ("value-passing", versions_of(objc_hooks("-receiveString:"), "-receiveString:", objc_hooks("-receiveString:", "-receiveInt:") + SWIFT_HOOKS + DIGEST_HOOKS, "-receiveInt:", "token()", "CC_SHA256")),
}


def runs_of(device: Device) -> list[dict[str, Any]]:
    return [{"name": name, "app": VERSIONS[name][0]} for name in (["ios"] if device.platform == "ios" else ["java", "native"])]


def recorded_since(output: Path, start: int) -> Counter[str]:
    with output.open("rb") as file:
        file.seek(start - 1)
        # frooky can be writing a line at the start and at the end.
        lines = file.read().split(b"\n")[1:-1]
    calls = [event for line in lines if (event := json.loads(line))["type"] == "call"]
    return Counter(event.get("method") or event["symbol"] for event in calls)


def difference(recorded: Counter[str], version: Version) -> str | None:
    if unexpected := recorded.keys() - version.functions:
        return f"records {', '.join(sorted(unexpected))}, which it doesn't hook"
    calls = max(recorded.values(), default=0)
    # The app is waiting while its memory is measured.
    if calls <= MAX_DIFFERENCE:
        return None
    if missing := [f"{name} ({recorded[name]} of about {calls} calls)" for name in sorted(version.functions) if recorded[name] < calls - MAX_DIFFERENCE]:
        return f"misses calls of {', '.join(missing)}"
    return None


def run_watch(recorder: Recorder, job: dict[str, Any]) -> dict[str, Any]:
    versions = VERSIONS[job["name"]][1]
    folder = Path(job["folder"])
    folder.mkdir(parents=True, exist_ok=True)
    hook_file = folder / "watched.yaml"
    hook_file.write_text(f"hookCollections:\n{versions[0].hook_file}", encoding="utf-8")
    problems: list[str] = []
    applied = {True: 0, False: 0}
    checked = 0
    # `count` of a sample is the number of changes so far.
    samples: list[dict[str, Any]] = []
    with AppRun(recorder, job["app"], [hook_file], folder, ("--watch",)) as run:
        try:
            deadline = time.monotonic() + job["minutes"] * 60
            while time.monotonic() < deadline:
                version = versions[(sum(applied.values()) + 1) % len(versions)]
                applied[version.is_valid] += 1
                hook_file.write_text(f"hookCollections:\n{version.hook_file}", encoding="utf-8")
                message = f"{'Updated' if version.is_valid else 'Not reloaded'} {hook_file.name}"
                run.wait_for(lambda message=message, count=applied[version.is_valid]: run.log.count(message) >= count, f"frooky didn't log `{message}`", CHANGE_TIMEOUT)
                time.sleep(ARRIVAL_SECONDS)
                start = run.output.stat().st_size
                # At random points of the test function.
                time.sleep(RECORD_SECONDS * random.uniform(0.5, 1.5))
                recorded = recorded_since(run.output, start)
                checked += max(recorded.values(), default=0) > MAX_DIFFERENCE
                if problem := difference(recorded, version):
                    problems.append(f"change {sum(applied.values())} {problem}")
                run.check_alive()
                samples += [{**sample, "count": sum(applied.values())} for sample in run.samples[len(samples) :]]
            problems = [*problems[:MAX_SHOWN], *([f"{len(problems) - MAX_SHOWN} more changes with a problem"] if len(problems) > MAX_SHOWN else [])]
            if not checked:
                problems.append("no version recorded an event")
            if leak := growth_during(samples, "change", MAX_BYTES_PER_CHANGE):
                problems.append(leak)
            problems += run.finish()
        except RuntimeError as err:
            problems.append(str(err))
        run.output.unlink(missing_ok=True)
    return {"changes": applied[True], "mistakes": applied[False], "checked": checked, "samples": samples, "problems": problems}


def main() -> int:
    if run_as_app_worker(run_watch):
        return 0
    args = app_run_parser(__doc__, MINUTES).parse_args()
    reports = run_on_devices("watch", args, runs_of)
    for report in reports or []:
        for result in report["results"]:
            print(f"\n{report['device']}: {describe(result)}")
            if result["samples"]:
                print(f"{result['changes']} changes and {result['mistakes']} mistakes, with {result['checked']} versions whose events were checked\n\n{memory_table(result['samples'], 'Changes')}")
    return 0 if reports and not any(result["problems"] for report in reports for result in report["results"]) else 1
