"""The charts of docs/performance.md, as text."""

from __future__ import annotations

import re
from collections.abc import Iterable
from dataclasses import dataclass

from benchmark_lib._performance_rows import END_TO_END, INSTALLATION, Rows

# Two devices next to each other. They are named like the columns of the tables.
ANDROID = ("API 35 x86_64", "API 36 ARM64")
IOS = ("iPhone", "iOS Simulator")
DEVICES = {"native": (ANDROID, IOS), "java": (ANDROID,), "objective-c": (IOS,), "swift": (IOS,)}
NOT_ON_IOS = ("+ javaStackTrace",)
# How the hooks of a chart get into an app on an iPhone without a jailbreak.
JAILED_HOOKS = {"native": "gum-graft", "objective-c": "swizzle", "swift": "gum-graft"}
# About as many characters as GitHub shows in a line.
WIDTH = 112
GAP = "   "
HEADING = re.compile(r"\S+(?: \S+)*")
NOT_MEASURED = "…"
# From here on, a decimal says nothing new and needs too much space.
WHOLE_FROM = 1000
# For less than half a block.
SMALL = "▏"
# The time of each row by device, None if it couldn't be measured.
Totals = dict[str, dict[str, float | None]]


@dataclass(frozen=True)
class Chart:
    title: str
    rows: Rows
    unit: str

    @property
    def devices(self) -> tuple[tuple[str, ...], ...]:
        return next(devices for kind, devices in DEVICES.items() if kind in self.title.lower())

    def heading_of(self, device: str) -> str:
        if device != "iPhone":
            return device
        return f"jailed iPhone ({next(way for kind, way in JAILED_HOOKS.items() if kind in self.title.lower())})"

    def labels_of(self, devices: tuple[str, ...]) -> list[str]:
        return [label for label in self.rows if devices is not IOS or label not in NOT_ON_IOS]


CHARTS = [*(Chart(title, rows, "ms") for title, rows in INSTALLATION.items()), *(Chart(title, rows, "µs") for title, rows in END_TO_END.items())]


def bars(added: Iterable[float | None], scale: float) -> list[str]:
    """What each row adds, after the time of the rows above. All parts are whole blocks, so that each bar starts where the one above ends."""
    texts = []
    end = 0
    for time in added:
        blocks = round((time or 0) / scale)
        texts.append("" if time is None else "░" * end + ("█" * blocks or (SMALL if time > 0 else "")))
        end += blocks
    return texts


def time_text(time: float) -> str:
    return f"{time:,.0f}" if time >= WHOLE_FROM else f"{time:.1f}"


def added_text(time: float) -> str:
    return f"+{time_text(time)}" if round(time, 1) > 0 else "~0"


def added_times(totals: dict[str, float | None], labels: list[str]) -> list[float | None]:
    """None for a row that wasn't measured."""
    added: list[float | None] = []
    before = 0.0
    for label in labels:
        total = totals.get(label)
        added.append(None if total is None else total - before)
        before = before if total is None else total
    return added


def cells_of_device(totals: dict[str, float | None], labels: list[str], scale: float, unit: str) -> list[tuple[str, str, str]]:
    """The bar, what the row adds, and its total time."""
    added = added_times(totals, labels)
    first = next((index for index, time in enumerate(added) if time is not None), None)
    cells = []
    for index, (label, time, text) in enumerate(zip(labels, added, bars(added, scale), strict=True)):
        total = totals.get(label)
        if time is None or total is None:
            cells.append(("", NOT_MEASURED, NOT_MEASURED))
        else:
            added_cell = "" if index == first else added_text(time)
            cells.append((text, added_cell and f"{added_cell} {unit}", f"{time_text(total)} {unit}"))
    return cells


def draw_chart(chart: Chart, totals: Totals) -> list[str]:
    """What each row adds to the time of the row above it, and their sum."""
    # As the chart shows them, so that the numbers add up.
    totals = {device: {label: None if total is None else round(total, 0 if total >= WHOLE_FROM else 1) for label, total in times.items()} for device, times in totals.items()}
    added_title, total_title = f"{'added':>9}", f"{'total':>9}"
    label_width = max(map(len, chart.rows))
    bar_width = (WIDTH - label_width) // 2 - len(f"{GAP} {added_title} {total_title}")
    column_width = bar_width + len(f" {added_title} {total_title}")
    scale = max((total for times in totals.values() for total in times.values() if total is not None), default=0) / bar_width or 1

    def line(label: str, cells: Iterable[tuple[str, str, str]]) -> str:
        columns = (f"{text:{bar_width}} {added:>{len(added_title)}} {total:>{len(total_title)}}" for text, added, total in cells)
        return GAP.join([f"{label:{label_width}}", *columns]).rstrip()

    # The rounded parts together can be longer than the total.
    rows = [added_times(totals[device], chart.labels_of(devices)) for devices in chart.devices for device in devices if device in totals]
    while any(len(text) > bar_width for added in rows for text in bars(added, scale)):
        scale *= 1.01
    lines = [f"{chart.title}, █ ≈ {scale:.1f} {chart.unit}"]
    for devices in chart.devices:
        labels = chart.labels_of(devices)
        columns = [cells_of_device(totals.get(device, {}), labels, scale, chart.unit) for device in devices]
        lines += ["", GAP.join([" " * label_width, *(f"{chart.heading_of(device):{column_width}}" for device in devices)]).rstrip(), line("", [("", added_title, total_title) for _ in devices])]
        lines += [line(label, cells) for label, *cells in zip(labels, *columns, strict=True)]
    return lines


def read_totals(lines: list[str]) -> Totals:
    """The times that a chart shows."""
    totals: Totals = {}
    starts: list[tuple[str, int]] = []
    for line in filter(None, lines[1:]):
        if line.startswith(" "):
            if "added" not in line.split():
                starts = [(re.sub(r"^jailed | \(.*\)$", "", match[0]), match.start()) for match in HEADING.finditer(line)]
            continue
        ends = [start for _, start in starts[1:]] + [len(line)]
        for (device, start), end in zip(starts, ends, strict=True):
            if cells := line[start:end].split():
                # The last cell is the unit.
                label = line[: starts[0][1]].strip()
                totals.setdefault(device, {})[label] = None if cells[-1] == NOT_MEASURED else float(cells[-2].replace(",", ""))
    return totals
