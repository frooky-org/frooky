#!/usr/bin/env python3
"""Record the examples of docs/examples/ on devices, check their `# Expected` comments, and compare them with an earlier version (docs/develop.md)."""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from dataclasses import asdict, dataclass, field, replace
from pathlib import Path
from typing import Any

from device_lib._device import AGENT_DIR, ROOT, Device
from device_lib._device_selection import add_common_args, add_selection_args, apply_adb_host, ready_appium_urls, select_devices
from device_lib._device_tests import APPIUM_BASE_SYSTEM_PORT, _integration_env
from release_lib._baseline import AGENT, baseline, last_release, python_environment
from release_lib._event_changes import changed_names, changes, fields_of, unstable
from release_lib._example_runs import EXAMPLES, Run, plan_runs
from release_lib._expected_events import expected_comment, not_found

NOW = "now"


@dataclass
class Version:
    name: str
    root: Path
    # The examples whose hook file it accepts.
    examples: set[str]


@dataclass
class Recording:
    version: Version
    run: Run
    # The second recording of a version shows which fields differ in every run.
    repeat: bool = False
    folder: Path = Path()


@dataclass
class Recorded:
    """What one version recorded for one example in one run."""

    calls: list[dict[str, Any]] = field(default_factory=list)
    hooks: list[dict[str, Any]] = field(default_factory=list)
    log: str = ""


def all_examples(root: Path, pattern: str) -> list[str]:
    examples = root / EXAMPLES
    return [name for path in sorted(examples.glob("*/**/*.yaml")) if pattern.lower() in (name := path.relative_to(examples).as_posix()).lower()]


def validation_error(root: Path, names: list[str]) -> str | None:
    command = [sys.executable, "-P", "-m", "frooky", "--validate", *(str(root / EXAMPLES / name) for name in names)]
    result = subprocess.run(command, cwd=root, env=python_environment(root), capture_output=True, text=True)
    return (result.stdout + result.stderr).strip() if result.returncode else None


def accepted_examples(root: Path, names: list[str]) -> set[str]:
    """The examples that this version has and whose hook file it accepts."""
    names = [name for name in names if (root / EXAMPLES / name).is_file()]
    if validation_error(root, names) is None:
        return set(names)
    with ThreadPoolExecutor() as pool:
        return {name for name, error in zip(names, pool.map(lambda name: validation_error(root, [name]), names), strict=True) if error is None}


def build_agent(root: Path) -> None:
    # frooky doesn't start without the agents of both platforms.
    builds = {platform: subprocess.Popen(["npm", "run", "--silent", f"build:prod:{platform}"], cwd=root / AGENT) for platform in ("android", "ios")}
    if failed := [platform for platform, build in builds.items() if build.wait()]:
        sys.exit(f"Can't build the agent of the earlier version for {', '.join(failed)}")


def read_run(folder: Path, root: Path, examples: list[str]) -> dict[str, Recorded]:
    recorded = {name: Recorded(log=(folder / "frooky.log").read_text(encoding="utf-8", errors="replace")) for name in examples}
    prefix = f"{root / EXAMPLES}/"
    with (folder / "output.ndjson").open(encoding="utf-8") as lines:
        for record in map(json.loads, lines):
            if record["type"] == "call":
                for hook_file in record["hookFiles"]:
                    recorded[hook_file.removeprefix(prefix)].calls.append(record)
            for hook in record.get("hooks", []):
                recorded[hook["hookFile"].removeprefix(prefix)].hooks.append(hook)
    return recorded


def check_example(name: str, run: Run, recorded: Recorded) -> list[str]:
    comment = expected_comment((ROOT / EXAMPLES / name).read_text(encoding="utf-8"))
    if comment is None:
        return ["has no `# Expected` comment"]
    if run.late:
        return [f"{len(recorded.calls)} events, although frooky attached after the start of the app"] if recorded.calls else []
    if not recorded.calls and not run.crashes:
        return ["no events"]
    return [f"not in the events: {text}" for text in not_found(name, comment, recorded.calls, recorded.log)]


def record(device: Device, appium_url: str, system_port: int | None, recordings: list[Recording]) -> list[str | None]:
    """The error of each recording."""
    job = json.dumps({"platform": device.platform, "recordings": [{"title": f"{each.version.name}{' again' if each.repeat else ''}: {each.run.name}", "root": str(each.version.root), "folder": str(each.folder), "run": asdict(each.run)} for each in recordings]})
    env = _integration_env(device, appium_url, system_port=system_port)
    # The helpers of the integration tests start `frooky` from the PATH.
    env["PATH"] = f"{Path(sys.executable).parent}{os.pathsep}{env['PATH']}"
    # So that no line of the log is wrapped.
    env["COLUMNS"] = "1000"
    process = subprocess.Popen([sys.executable, __file__, "--worker"], env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    assert process.stdin and process.stdout and process.stderr
    process.stdin.write(job)
    process.stdin.close()
    last_line = ""
    for line in process.stderr:
        last_line = line.rstrip()
        print(f"{device.id}: {last_line}", flush=True)
    output = process.stdout.read()
    if process.wait():
        raise RuntimeError(f"the recording failed: {last_line}")
    return json.loads(output)


def plan(device: Device, names: list[str], versions: list[Version], output: Path) -> tuple[list[Recording], dict[str, str]]:
    """All recordings of a device, and the examples that it can't record, with the reason."""
    common = [name for name in names if all(name in version.examples for version in versions)]
    now, *earlier = versions
    runs, left_out = plan_runs(common, device, now.root)
    recordings = [Recording(version, run, repeat) for version in versions for run in runs for repeat in ((False, True) if earlier and run.shared else (False,))]
    # They would change what the examples of both versions record, e.g. by a hook on a caller.
    own_runs, own_left_out = plan_runs([name for name in names if name in now.examples and name not in common], device, now.root)
    recordings += [Recording(now, replace(run, name=f"{run.name}-new")) for run in own_runs]
    for recording in recordings:
        recording.folder = output / device.id / f"{recording.version.name.replace('/', '_')}{'-again' if recording.repeat else ''}" / recording.run.name
    return recordings, left_out | own_left_out


def examine_device(device: Device, appium_url: str, system_port: int | None, output: Path, versions: list[Version], names: list[str]) -> tuple[list[str], bool]:
    """The report of a device, and whether everything fits."""
    now, *earlier = versions
    names = [name for name in names if name.startswith(f"{device.platform}/")]
    recordings, left_out = plan(device, names, versions, output)
    problems = [f"{name}: frooky doesn't accept the hook file: {validation_error(now.root, [name])}" for name in names if name not in now.examples]
    recorded: dict[tuple[str, bool, str, str], Recorded] = {}
    for recording, error in zip(recordings, record(device, appium_url, system_port, recordings), strict=True):
        version, run = recording.version, recording.run
        if error:
            problems.append(f"{version.name}: {run.name} was not recorded, so nothing is known about its examples ({', '.join(run.examples)}): {error} ({recording.folder / 'frooky.log'})")
            continue
        for name, example in read_run(recording.folder, version.root, run.examples).items():
            recorded[version.name, recording.repeat, run.name, name] = example
            if version is now and not recording.repeat:
                problems += [f"{name}{' (attached)' if run.late else ''}: {problem}" for problem in check_example(name, run, example)]

    checked = {name for version, repeat, _, name in recorded if version == NOW and not repeat}
    lines = [f"{len(checked)} of {len(names)} examples recorded, in {output / device.id}"]
    lines += [f"NOT CHECKED: {name}: {reason}" for name, reason in left_out.items()]
    lines += [f"DOESN'T FIT: {problem}" for problem in problems]
    for version in earlier:
        lines += compare(version, now, names, recorded)
    return lines, not problems


def compare(version: Version, now: Version, names: list[str], recorded: dict[tuple[str, bool, str, str], Recorded]) -> list[str]:
    lines = []
    for name in names:
        if not (version.root / EXAMPLES / name).is_file():
            lines.append(f"NEW since {version.name}: {name}")
        elif (name in version.examples) != (name in now.examples):
            lines.append(f"CHANGED since {version.name}: {name}: only {'the earlier' if name in version.examples else 'this'} version accepts the hook file")
    same = 0
    # Such a change often is in most examples, so it is listed once for all of them.
    names_changed: dict[str, set[str]] = defaultdict(set)
    for (label, repeat, run, name), example in recorded.items():
        before = recorded.get((version.name, False, run, name))
        if label != NOW or repeat or not before:
            continue
        old, new = fields_of(before.calls, before.hooks), fields_of(example.calls, example.hooks)
        ignored: set[tuple[str, str]] = set()
        for each, once in ((version.name, old), (NOW, new)):
            if again := recorded.get((each, True, run, name)):
                ignored |= unstable(once, fields_of(again.calls, again.hooks))
        lines += [f"NOT COMPARED: {name}: {target}: {path} (it differs between two recordings of one version)" for target, path in sorted(ignored)]
        found = changes(old, new, ignored)
        for changed in (changed_here := changed_names(old, new, ignored)):
            names_changed[changed].add(name)
        same += not found and not changed_here
        if found:
            edited = (version.root / EXAMPLES / name).read_bytes() != (now.root / EXAMPLES / name).read_bytes()
            lines += [f"CHANGED since {version.name}: {name}{' (its file changed too)' if edited else ''}", *(f"    {line}" for line in found)]
    if names_changed:
        lines.append(f"CHANGED since {version.name}: fields whose value differs in every run, so only their names are compared")
        lines += [f"    {changed} ({len(examples)} examples, e.g. {min(examples)})" for changed, examples in sorted(names_changed.items())]
    return [*lines, f"{same} recordings are the same as with {version.name}"]


def run_worker() -> int:
    from release_lib._record_device import record_all

    print(json.dumps(record_all(json.load(sys.stdin))))
    return 0


def warn_about_old_agent() -> None:
    built = min((path.stat().st_mtime for path in (AGENT_DIR / "dist").glob("agent-*.js")), default=0)
    if built < max(path.stat().st_mtime for path in (AGENT_DIR / "src").rglob("*.ts") if not path.name.endswith(".test.ts")):
        print("The agent in frooky/agent/dist/ is older than its source: build it first (uv run scripts/compile_agent.py --prod)", file=sys.stderr)


def main() -> int:
    if sys.argv[1:] == ["--worker"]:
        return run_worker()
    parser = argparse.ArgumentParser(description=__doc__)
    add_common_args(parser)
    add_selection_args(parser, allow_all=True)
    parser.add_argument("-k", dest="pattern", default="", metavar="TEXT", help="Only the examples whose path contains this text, e.g. 03_decoders")
    parser.add_argument("-o", "--output", type=Path, default=ROOT / "results" / "examples", metavar="FOLDER", help="Folder for the recordings (default: results/examples)")
    parser.add_argument("--compare", nargs="?", const="", metavar="VERSION", help="Also record the examples with this tag, branch or commit (default: the last release), and show what changed")
    args = parser.parse_args()

    apply_adb_host(args.adb_host)
    devices = select_devices(args, default_all=False)
    if not devices:
        sys.exit("No matching device found (run `uv run scripts/devices.py list`)")
    urls, problems = ready_appium_urls(args, devices)
    warn_about_old_agent()
    several_androids = sum(device.platform == "android" for device in devices) > 1
    ref = args.compare or (last_release() if args.compare is not None else None)

    examples = all_examples(ROOT, args.pattern)
    if not examples:
        sys.exit(f"No example has {args.pattern!r} in its path")

    with baseline(ref) if ref else nullcontext() as copy:
        versions = [Version(NOW, ROOT, accepted_examples(ROOT, examples))]
        if copy and ref:
            build_agent(copy)
            versions.append(Version(ref, copy, accepted_examples(copy, examples)))

        def examine(index: int, device: Device) -> tuple[list[str], bool]:
            try:
                if device.id in problems:
                    raise RuntimeError(problems[device.id])
                return examine_device(device, urls[device.id], APPIUM_BASE_SYSTEM_PORT + index if several_androids else None, args.output.resolve(), versions, examples)
            # A device that fails must not hide the results of the others.
            except Exception as err:
                return [f"FAILED: {type(err).__name__}: {err}"], False

        with ThreadPoolExecutor(max_workers=len(devices)) as pool:
            reports = list(pool.map(examine, range(len(devices)), devices))

    for device, (lines, _) in zip(devices, reports, strict=True):
        print(f"\n===== {device.title()} =====", *lines, sep="\n")
    return 0 if all(fits for _, fits in reports) else 1


if __name__ == "__main__":
    raise SystemExit(main())
