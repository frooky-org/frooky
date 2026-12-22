"""The numbers in the text of the performance pages in docs/: their sentences with `{}` for each number, and where the numbers come from."""

from __future__ import annotations

import statistics
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from typing import Any

from benchmark_lib._performance_rows import JAVA_LISTS, SHORT_TEXTS, UNHOOKED

# By device ID, case and measurement.
Data = dict[str, dict[str, dict[str, Any]]]

HOOKED = {"native": ("function", "10 libraries"), "java": ("method", "100 classes"), "objc": ("method", "100 classes"), "swift": ("method", "100 types")}
FAST_KINDS = ("native", "objc", "swift")
MANY_ANDROID_HOOKS = "`javax.crypto.*`, `EVP_*`"
MANY_IOS_HOOKS = "`-*` of `NSURL`, `CC*`"


@dataclass
class Sentence:
    text: str
    # The benchmarks whose results it needs, of all devices.
    needs: tuple[str, ...]
    numbers: Callable[[], list[str]]


def rounded(value: float, digits: int = 2) -> str:
    """Two significant digits, as `0.05`, `7`, `56` or `6,500`."""
    return f"{float(f'{value:.{digits}g}'):,.10f}".rstrip("0").rstrip(".")


def span(values: Iterable[float], digits: int = 2) -> str:
    texts = [rounded(value, digits) for value in sorted(values)]
    return texts[0] if texts[0] == texts[-1] else f"{texts[0]}-{texts[-1]}"


def medians(data: Data, names: Iterable[str], key: str, scale: float = 1) -> list[float]:
    return [statistics.median(cases[name][key]) / scale for cases in data.values() for name in names if key in cases.get(name, {})]


def differences(data: Data, pairs: list[tuple[str, str]], key: str, scale: float = 1) -> list[float]:
    """How much more the first case of each pair takes than the second one, on each device."""
    return [(statistics.median(cases[name][key]) - statistics.median(cases[base][key])) / scale for cases in data.values() for name, base in pairs if key in cases.get(name, {}) and key in cases.get(base, {})]


def values(data: Data, key: str) -> list[Any]:
    return [result[key] for cases in data.values() for result in cases.values() if key in result]


def ms_per_further_hook(install: Data, *kinds: str, key: str = "totalNs") -> list[float]:
    """From 1 to 100 hooks with exact names."""
    pairs = [(f"{kind}: 100 {hooked}s of {places}", f"{kind}: 1 {hooked}") for kind in kinds for hooked, places in [HOOKED[kind]]]
    return differences(install, pairs, key, 99e6)


def sentences(data: dict[str, Data], android: set[str], ios: set[str]) -> list[Sentence]:
    hooks, startup, stress, host = (data[kind] for kind in ("hooks", "startup", "stress", "host"))

    def on(devices: Iterable[str], cases: Data) -> Data:
        return {device_id: cases[device_id] for device_id in devices if device_id in cases}

    def times_as_long() -> str:
        """A call of the function with a simple native hook, compared with one without a hook."""
        with_hook, without = (medians(hooks, [f"native end to end: {step}"], "stackedNs") for step in ("simple hook", "not hooked"))
        return span(hooked / unhooked for hooked, unhooked in zip(with_hook, without, strict=True))

    def added(*steps: str) -> str:
        """What a feature adds to a call, from pairs like `native: inout - return value`."""
        pairs = [(f"{kind} end to end: {step}", f"{kind} end to end: {base}") for kind, pair in (text.split(": ") for text in steps) for step, base in [pair.split(" - ")]]
        return span(differences(hooks, pairs, "stackedNs", 1e3))

    def dropped(name: str, *kinds: str) -> str:
        return span(medians(hooks, [f"{kind}: {name} drops" for kind in kinds], "wallNs", 1e3))

    def rates_of_host() -> list[str]:
        short = {name: result["eventsPerSecond"][0] for name, result in host["host"].items()}
        return [rounded(short["default"] / 1e6), *(rounded(short[f"`{option}`"]) for option in ("--minimal", "--format json", "--print-events"))]

    return [
        Sentence("| A function of 1 µs takes {} times as long with a simple native hook", ("hooks",), lambda: [times_as_long()]),
        Sentence(
            "| {} µs for a native hook that decodes two arguments and the return value, {} µs for such a Java hook",
            ("hooks",),
            lambda: [span(medians(hooks, [f"{kind} end to end: return value"], "stackedNs", 1e3)) for kind in ("native", "java")],
        ),
        Sentence(
            "| {} µs for a call that a `callerFilter` drops, {} µs for an `argFilter`",
            ("hooks",),
            lambda: [dropped(name, *FAST_KINDS) for name in ("callerFilter", "argFilter")],
        ),
        Sentence(
            "| {} µs for a Java call that an `argFilter` drops, {} µs for a `callerFilter`",
            ("hooks",),
            lambda: [dropped(name, "java") for name in ("argFilter", "callerFilter")],
        ),
        Sentence(
            "| {} µs more for each parameter or return value",
            ("hooks",),
            lambda: [added("native: simple decoder - simple hook", "native: complex decoder - simple decoder", "native: return value - complex decoder")],
        ),
        Sentence("| {} µs for a buffer of 16 bytes", ("hooks",), lambda: [added("native: inout - return value", "objc: inout - return value")]),
        Sentence(
            "| {} µs more with `nativeStackTrace`, {} µs more with `javaStackTrace` in Java hooks",
            ("hooks",),
            lambda: [
                added("native: nativeStackTrace - inout", "objc: nativeStackTrace - inout", "swift: nativeStackTrace - return value"),
                added("java: javaStackTrace - inout"),
            ],
        ),
        Sentence(
            "| {} ms for a Java list with 100 texts, {} µs for a short text",
            ("hooks",),
            lambda: [span(medians(hooks, JAVA_LISTS[-1:], "decodingNs", 1e6)), span(medians(hooks, SHORT_TEXTS, "decodingNs", 1e3))],
        ),
        Sentence(
            "It still takes longer than without a hook, where 100 calls take at most {} µs.",
            ("hooks",),
            lambda: [rounded(max(statistics.median(cases[name]["seriesNs"]["100"]) for cases in hooks.values() for name in UNHOOKED if "seriesNs" in cases.get(name, {})) / 1e3)],
        ),
        Sentence(
            "On the desktop, frooky writes {} million short events per second to `output.ndjson`, {} with `--minimal`, {} with `--format json`, and {} with `--print-events`",
            ("host",),
            rates_of_host,
        ),
        Sentence(
            "`javax.crypto.*` and `EVP_*` hook more than {} methods and functions, `-*` of `NSURL` and `CC*` more than {}.",
            ("startup",),
            lambda: [f"{int(min(medians(startup, [name], 'hooks')) // 100 * 100):,}" for name in (MANY_ANDROID_HOOKS, MANY_IOS_HOOKS)],
        ),
        Sentence(
            "the app made {} million calls, and frooky recorded {} million events and dropped {}.",
            ("stress",),
            lambda: [
                rounded(sum(values(stress, "calls")) / 1e6),
                rounded((sum(values(stress, "recorded")) + sum(map(sum, values(stress, "unloadedEvents")))) / 1e6),
                str(sum(values(stress, "dropped")) or "none"),
            ],
        ),
        Sentence(
            "The longest single wait of a thread was {} ms on Android and {} ms on iOS",
            ("stress",),
            lambda: [f"{max(values(on(devices, stress), 'longestWaitNs')) / 1e6:.0f}" for devices in (android, ios)],
        ),
    ]
