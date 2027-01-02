"""The numbers in the text of the performance pages in docs/: their sentences with `{}` for each number, and where the numbers come from."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

# By device ID, case and measurement.
Data = dict[str, dict[str, dict[str, Any]]]


@dataclass
class Sentence:
    text: str
    # The benchmarks whose results it needs, of all devices.
    needs: tuple[str, ...]
    numbers: Callable[[], list[str]]


def rounded(value: float, digits: int = 2) -> str:
    """Two significant digits, as `0.05`, `7`, `56` or `6,500`."""
    return f"{float(f'{value:.{digits}g}'):,.10f}".rstrip("0").rstrip(".")


def sentences(data: dict[str, Data]) -> list[Sentence]:
    host = data["host"]

    def rates_of_host() -> list[str]:
        fastest = {name: max(result["eventsPerSecond"]) for name, result in host["host"].items()}
        return [rounded(fastest["default"] / 1e6), *(rounded(fastest[f"`{option}`"]) for option in ("--minimal", "--format json", "--print-events"))]

    return [
        Sentence(
            "On the desktop, frooky writes {} million short events per second to `output.ndjson`, {} with `--minimal`, {} with `--format json`, and {} with `--print-events`",
            ("host",),
            rates_of_host,
        ),
    ]
