"""What changed in the events of an example between two recordings."""

from __future__ import annotations

import json
import re
from collections import defaultdict
from collections.abc import Iterable, Iterator
from typing import Any

# The value of each field of a target (a method or function) in all its events, by (target, path of the field).
Fields = dict[tuple[str, str], set[str]]

OTHER_IN_EVERY_RUN = {"objectId", "hashCode", "address", "fd"}
FILE_DESCRIPTORS = ("fd", "sockfd")
ANOTHER_VALUE = "<another value in every run>"
RECORD = {"id", "timestamp", "type", "kind", "hookFiles"}
TARGET = ("javaClass", "objcClass", "swiftType", "module", "method", "symbol", "offset")
REPLACEMENTS = [
    (re.compile(pattern), replacement)
    for pattern, replacement in (
        (r"0x[0-9a-f]+ \(null:0x[0-9a-f]+\)", "<address>"),
        (r"(?<=:)0x[0-9a-f]+(?=\))", "<address>"),
        # The id of a Java object, e.g. `android.webkit.WebView@1f2e3d4`.
        (r"(?<=\w@)[0-9a-f]{1,8}(?=\")", "<id>"),
        (r"\b0x(?:b4[0-9a-f]{14}|7[0-9a-f]{9}|7[0-9a-f]{11}|[1-9a-f][0-9a-f]{8})\b", "<address>"),
        (r"/[^\s\"]*/Containers/Data/Application/[0-9A-F-]{36}", "<container>"),
        (r"\b[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}\b", "<uuid>"),
        (r"/data/app/.*?/base\.apk", "/data/app/<app>/base.apk"),
        (r"/proc/\d+", "/proc/<pid>"),
        (r"\bsocket:\[\d+\]", "socket:[<inode>]"),
        (r"(?<=\d:)\d{5}\b", "<port>"),
        # The results of the target app as JSON text or bytes: Swift encodes the keys in another order in every run.
        (r"(?:\[\{\\\"|0x5b7b22)[^ ]*(?: .*)?", '<results as JSON>"'),
    )
]


def _flat(value: Any, path: str = "") -> Iterator[tuple[str, str]]:
    if isinstance(value, dict) and value:
        if value.get("name") in FILE_DESCRIPTORS and isinstance(value.get("value"), int):
            value = {**value, "value": "<fd>"}
        elif str(value.get("type")).startswith("Swift.Set<") and isinstance(value.get("value"), list):
            value = {**value, "value": sorted(value["value"], key=str)}
        for key, item in value.items():
            field = f"{path}.{key}" if path else key
            if key in OTHER_IN_EVERY_RUN:
                yield field, ANOTHER_VALUE
            else:
                yield from _flat(item, field)
    elif isinstance(value, list) and value:
        for index, item in enumerate(value):
            yield from _flat(item, f"{path}[{index}]")
    else:
        text = json.dumps(value, ensure_ascii=False)
        for pattern, replacement in REPLACEMENTS:
            text = pattern.sub(replacement, text)
        yield path, text


def _target(record: dict[str, Any]) -> str:
    # The symbol of a Swift method is its mangled name. Versions before v0.13.0rc1 have no `-` or `+` at a method of Objective-C.
    return " ".join(str(record[key]).lstrip("+-") for key in TARGET if key in record and not (key == "symbol" and "method" in record))


def fields_of(calls: Iterable[dict[str, Any]], hooks: Iterable[dict[str, Any]]) -> Fields:
    """`hooks` are those of the `session-end` record: their state is a field too."""
    fields: Fields = defaultdict(set)
    counts: dict[str, int] = defaultdict(int)
    for record in calls:
        target = _target(record)
        counts[target] += 1
        for path, value in _flat({key: value for key, value in record.items() if key not in TARGET and key not in RECORD}):
            fields[target, path].add(value)
    for hook in hooks:
        # Only the class that has the code tells the hooks of an interface apart.
        code = f" in {hook['implementingClass']}" if "implementingClass" in hook else ""
        fields[_target(hook), f"state of the hook{code}"].add(hook["state"])
    for target, count in counts.items():
        fields[target, "number of events"].add(str(count))
    return fields


def unstable(once: Fields, again: Fields) -> set[tuple[str, str]]:
    """The fields that differ between two recordings of the same version."""
    return {field for field in once.keys() | again.keys() if once.get(field) != again.get(field)}


def changed_names(before: Fields, now: Fields, ignored: set[tuple[str, str]]) -> set[str]:
    """The fields that only one version has, of those whose value differs in every run: `- hashCode`, `+ objectId`."""
    names = set()
    for sign, fields, others in (("-", before, now), ("+", now, before)):
        names |= {f"{sign} {path.rpartition('.')[2]}" for (target, path), values in fields.items() if values == {ANOTHER_VALUE} and (target, path) not in others and (target, path) not in ignored}
    return names


def changes(before: Fields, now: Fields, ignored: set[tuple[str, str]]) -> list[str]:
    """The other changes, by target and field."""
    lines = []
    for target, path in sorted((before.keys() | now.keys()) - ignored):
        old, new = before.get((target, path), set()), now.get((target, path), set())
        if old != new and old | new != {ANOTHER_VALUE}:
            lines += [f"{target}: {path}", *(f"  - {value}" for value in sorted(old - new)), *(f"  + {value}" for value in sorted(new - old))]
    return lines
