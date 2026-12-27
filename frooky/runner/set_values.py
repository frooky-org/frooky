"""Keeps the large integers of `set` and of constants exact on their way to the agent, whose JavaScript numbers round above 2^53.

frooky/agent/scripts/build_lib/setIntegers.js does the same for an agent that is built with its hook files.
"""

from __future__ import annotations

from typing import Any

MAX_SAFE_INTEGER = 2**53 - 1

# The decoders with the names and values of constants.
_NAMED_VALUES = ("constant", "bitmask")


def mark_large_integers(config: dict[str, Any]) -> dict[str, Any]:
    """The hook file with each large integer of a `set` or a constant as `{"$integer": "<text>"}`."""
    # `metadata` goes into the output as it is.
    return {key: value if key == "metadata" else _marked(value) for key, value in config.items()}


def _marked(value: Any, is_exact: bool = False, parent: str = "") -> Any:
    if isinstance(value, dict):
        return {key: _marked(item, is_exact or key == "set" or (parent == "decoder" and key in _NAMED_VALUES), key) for key, item in value.items()}
    if isinstance(value, list):
        return [_marked(item, is_exact) for item in value]
    if is_exact and type(value) is int and abs(value) > MAX_SAFE_INTEGER:
        return {"$integer": str(value)}
    return value
