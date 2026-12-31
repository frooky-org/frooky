"""Finds memory that frooky or the app keeps for every call or reload."""

from __future__ import annotations

from typing import Any

MB = 1e6
# Less isn't distinguishable from the memory that a heap can't reuse at once.
MAX_GROWTH_BYTES = 1_000_000


def growing_memory(before: dict[str, int], after: dict[str, int], count: int, unit: str, max_bytes: int, max_growth: int = MAX_GROWTH_BYTES) -> str | None:
    """`max_bytes` are per `unit`, of which there were `count` in between."""
    grown = {heap: after[heap] - before[heap] for heap in before}
    leaks = [f"{size / max(count, 1):,.0f} bytes per {unit} in the memory of the {heap}" for heap, size in grown.items() if size > max(max_growth, max_bytes * count)]
    return f"it keeps {', '.join(leaks)}" if leaks else None


def growth_during(samples: list[dict[str, Any]], unit: str, max_bytes: int) -> str | None:
    """Compares the lowest values of the second and the last third, as caches fill in the first one, and a heap can free much at once."""
    third = max(1, len(samples) // 3)
    middle, last = samples[-2 * third : -third] or samples[:1], samples[-third:]
    before, after = ({heap: min(sample["memory"][heap] for sample in part) for heap in part[0]["memory"]} for part in (middle, last))
    return growing_memory(before, after, last[0]["count"] - middle[0]["count"], unit, max_bytes)


def memory_table(samples: list[dict[str, Any]], counted: str) -> str:
    heaps = list(samples[0]["memory"])
    lines = [f"| {counted} | " + " | ".join(f"{heap} (MB)" for heap in heaps) + " |", "| ---: |" + " ---: |" * len(heaps)]
    # The first, the last and some in between are enough to see a trend.
    shown = [*samples[:-1][:: max(1, len(samples) // 10)], samples[-1]]
    return "\n".join([*lines, *(f"| {sample['count']:,} | " + " | ".join(f"{size / MB:.1f}" for size in sample["memory"].values()) + " |" for sample in shown)])
