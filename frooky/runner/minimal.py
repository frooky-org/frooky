from __future__ import annotations

import json

from ..events import CALL
from .event_lines import parse_event, serialize_event, split_events

_KEPT_FIELDS = (
    "javaClass",
    "objcClass",
    "swiftType",
    "module",
    "method",
    "symbol",
    "offset",
    "hashCode",
    "argsIn",
    "argsOut",
    "returnValue",
    "exception",
    "stackTrace",
)


def minimal_event(event: dict) -> dict:
    minimal = {key: event[key] for key in _KEPT_FIELDS if key in event}
    # A Swift event's symbol is only the mangled form of its type and method.
    if "swiftType" in minimal:
        minimal.pop("symbol", None)
    # The one of a native event is the hash of its function, which `symbol` or `offset` already names.
    if event.get("kind") == "native":
        minimal.pop("hashCode", None)
    return minimal


def _serialize_minimal(event: dict, ensure_ascii: bool) -> str:
    return json.dumps(minimal_event(event), ensure_ascii=ensure_ascii, separators=(",", ":"))


def _minimize_line(line: str) -> str | None:
    event = parse_event(line)
    if event is None:
        return line
    return serialize_event(event, _serialize_minimal) if event.get("type") == CALL else None


def minimize_ndjson(ndjson: str) -> str:
    return "\n".join(line for line in map(_minimize_line, split_events(ndjson)) if line is not None)
