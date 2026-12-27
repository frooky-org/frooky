"""Which examples are recorded together in one run of frooky, and which ones a device can't record."""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass, field
from pathlib import Path

from device_lib._device import Device

EXAMPLES = Path("docs") / "examples"
APPS = {
    "android/java": "value-passing-java",
    "android/native": "value-passing-native",
    "ios/objc": "value-passing",
    "ios/native": "value-passing",
    "ios/swift": "value-passing",
    "ios/swift/08_stripped_apps": "value-passing-release",
}
CRASH = "android/native/09_custom_scripts/01_crash.yaml"
SPAWN_VS_ATTACH = "01_spawn_vs_attach.yaml"
# Their offsets fit one build of the target app only (update-native-offsets skill).
X86_64_OFFSETS = ("android/native/01_basic_hooking/02_hook_by_offset.yaml", CRASH)
SIMULATOR_OFFSETS = ("ios/swift/08_stripped_apps/04_offsets.yaml",)


@dataclass
class Run:
    name: str
    app: str
    examples: list[str] = field(default_factory=list)
    spawn: bool = False
    script: str | None = None
    # "Start" crashes the app.
    crashes: bool = False
    # The app is running before frooky attaches, so that an example of early hooking records nothing.
    late: bool = False
    # Several examples with what Android and iOS call on their own, so two recordings can differ.
    shared: bool = False


def _app(example: str) -> str:
    return next(APPS[str(folder)] for folder in Path(example).parents if str(folder) in APPS)


def _left_out(example: str, device: Device) -> str | None:
    if example in X86_64_OFFSETS and device.arch != "x86_64":
        return "its offsets are those of the x86_64 build"
    if example in SIMULATOR_OFFSETS and device.kind != "simulator":
        return "its offset is the one of the build for the Simulator"
    return None


def _own_run(example: str, root: Path) -> bool:
    # `set` and a script change what the other examples would record.
    return "/10_set_values/" in example or (root / EXAMPLES / example).with_suffix(".js").is_file()


def plan_runs(examples: Iterable[str], device: Device, root: Path) -> tuple[list[Run], dict[str, str]]:
    """The runs for the examples (paths below docs/examples/) of this device's platform, and the examples left out, with the reason."""
    # Frida Gadget can't spawn an app.
    spawn = device.frida_mode != "gadget"
    runs: dict[str, Run] = {}
    left_out: dict[str, str] = {}
    for example in examples:
        if reason := _left_out(example, device):
            left_out[example] = reason
            continue
        app = _app(example)
        script = (EXAMPLES / example).with_suffix(".js")
        if _own_run(example, root):
            name = example.removesuffix(".yaml").replace("/", "-")
            runs[name] = Run(name, app, [example], spawn, str(script) if (root / script).is_file() else None, crashes=example == CRASH)
            continue
        # `installEarly: true` changes how the libraries of the other examples load.
        name = f"{app}-early" if example.startswith("android/native/08_early_hooking/") else app
        runs.setdefault(name, Run(name, app, spawn=spawn, shared=True)).examples.append(example)
        if example.endswith(SPAWN_VS_ATTACH):
            runs.setdefault(f"{app}-attach", Run(f"{app}-attach", app, late=True)).examples.append(example)
    # The app that crashes leaves a dialog behind.
    return sorted(runs.values(), key=lambda run: run.crashes), left_out
