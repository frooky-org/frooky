"""Checks the `# Expected` comment of an example against the events that frooky recorded for it.

The comments are written for people, so only what can be looked up is checked: each quoted text, each `key: value`, each
number that follows a name, which methods have events and which have none, and the lines of an expected log.
"""

from __future__ import annotations

import json
import re
from collections.abc import Iterable, Iterator
from typing import Any

EXPECTED_LOG = "Expected log:"
QUOTED = re.compile(r'"(?:[^"\\]|\\.)*"' + r"|(?<!\w)'[^']*'(?=[,}\]\s])")
# Each quoted text is replaced by one of these characters, so that nothing inside of it is taken for a part of the comment.
FIRST_MARK, MARKS = 0xE000, "\ue000-\uf8ff"
NOT_AN_EVENT = re.compile(
    "|".join(
        (
            r"`[^`\n]*`",
            # What is not recorded: `none for the key "theme"`, `only "sdk_flush", not "button_click"`.
            r"\b(?:none|no event|not)\b[^\n;)]*",
            # What another hook file or another device would record.
            r"\bor without\b[\s\S]*",
            r"(?:^\s*|[;(][^;()\n]*?)\bwithout\b[^;)\n]*",
            r"\((?:\w+\(\) )?would be [^()]*\)",
            # An explanation: `78 ("N" of "Name:")`, `the app's ["user": "admin"]`.
            rf"[{MARKS}] of [{MARKS}]",
            r"\bthe app's \[[^\]]*\]",
            r"\bobjectId:? " + rf"[{MARKS}]",
            r"\[\d+\](?=[.: ])",
        )
    ),
    re.MULTILINE | re.IGNORECASE,
)
PLACEHOLDER = re.compile(r"<[^<>]*>|\.\.\.|\b0x(?:7[0-9a-f]{11}|[12][0-9a-f]{8})\b|(?<=\w@)[0-9a-f]{1,8}$")
# The name before the events of a method or function, e.g. `   write, read:  argsIn ...`.
LABEL = re.compile(r"^ {3}[^\s{][^{\n]*?:(?=\s)", re.MULTILINE)
# Also the name of a class: `receiveInt:`, `Secret.$init:`, `URL init(string:):`, `-receiveURL:`, `-canEvaluatePolicy:error::`.
METHOD = re.compile(r"(?:offset |objcClass |[+-])?(?:(?P<owner>\w+(?:\.\w+)*)[. ])?(?P<name>[\w$]+(?:\([\w:]*\)|(?::\w+)+:?)?):")
NOT_A_METHOD = {"spawn", "attach", "stackTrace", "maxDepth", "value"}
NO_EVENT = re.compile(r"(?:none|no event)\s*(?:[,;.(]|$)")
SINGLE_VALUE = re.compile(r"(-?\d+(?:\.\d+)?(?:e\+?\d+)?|true|false)\s*(?:\(.*)?")
FIELD = re.compile(rf"(?<=[{{,])\s*([A-Za-z_]\w*):\s([^,{{}}\[\](){MARKS}]*)")
PROSE = re.compile(r"<|the |up to |\.\.\.|$")
NUMBER = re.compile(r"([\w)]+)[: ]\s*(-?\d+(?:\.\d+)?(?:e\+?\d+)?)(?![\w.]|\s+(?:\w+ )?(?:events?|frames?|bytes?|calls|per)\b)")
NUMBERS = re.compile(r"\[[-\d.,\s\[\]]+\]")
# Fields whose value in the comment is the one of a single device or moment.
OTHER_ON_EACH_DEVICE = {"ios/native/03_decoders/09_known_structs.yaml": r"\b(?:tv_sec|tv_usec|release|version|machine): [^,{}]*"}


def expected_comment(example: str) -> str | None:
    lines = example.splitlines()
    start = next((index for index, line in enumerate(lines) if line.startswith("# Expected")), None)
    if start is None:
        return None
    end = next((index for index in range(start, len(lines)) if not lines[index].startswith("#")), len(lines))
    return "\n".join(line.removeprefix("#") for line in lines[start:end])


def _leaves(value: Any, key: str = "") -> Iterator[tuple[str, Any]]:
    """Each value with its key. An element of a list has the key of the list, and a key alone is a value too."""
    if isinstance(value, dict):
        for name, item in value.items():
            yield "", name
            yield from _leaves(item, name)
    elif isinstance(value, list):
        for item in value:
            yield from _leaves(item, key)
    else:
        yield key, value


def _text(value: Any) -> str:
    if isinstance(value, str):
        return value
    # A comment has 3 for 3.0, and 1e308 for 1e+308.
    return repr(float(value)) if isinstance(value, float) or ((isinstance(value, int) and not isinstance(value, bool)) and abs(value) < 2**53) else json.dumps(value)


def _parsed(text: str) -> str:
    try:
        return _text(json.loads(text))
    except json.JSONDecodeError:
        return text


def _pattern(expected: str) -> re.Pattern[str]:
    # A `...` is the end of a cut value or an abbreviation of the comment.
    pattern = ".*".join(re.escape(part) for part in PLACEHOLDER.split(expected))
    # Only a Debug build has this library, else the code is in the app's binary.
    return re.compile(pattern.replace(r"\.debug\.dylib", r"(?:\.debug\.dylib)?"), re.DOTALL)


def _unquoted(quoted: str) -> str:
    quoted = re.sub(r"\s*\n\s*", " ", quoted)
    try:
        return json.loads(quoted) if quoted.startswith('"') else quoted[1:-1]
    except json.JSONDecodeError:
        return quoted[1:-1]


def _labels(comment: str) -> Iterator[tuple[re.Match[str], str]]:
    """Each label that is the name of a method or function, with the text behind it."""
    for label in LABEL.finditer(comment):
        method = METHOD.fullmatch(label[0].strip())
        if method and method["name"] not in NOT_A_METHOD:
            yield method, comment[label.end() :].partition("\n")[0].strip()


def _events_of(method: re.Match[str], events: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    owner, name = method["owner"], method["name"].rstrip(":")

    def is_of_method(event: dict[str, Any]) -> bool:
        types = " ".join(event.get(key, "") for key in ("javaClass", "objcClass", "swiftType", "module"))

        def is_type(text: str) -> bool:
            return re.search(rf"(?<!\w){re.escape(text)}(?!\w)", types) is not None

        recorded = str(event.get("method") or event.get("symbol") or event.get("offset")).lstrip("+-").rstrip(":")
        # A comment can leave out the labels, `init` for `init(string:)`, and has no mangled names of C++.
        same_name = name in (recorded, re.split(r"[(:]", recorded)[0]) or (recorded.startswith("_Z") and name in recorded)
        return (same_name and (not owner or is_type(owner))) or is_type(f"{owner}.{name}" if owner else name)

    return [event for event in events if is_of_method(event)]


def not_found(name: str, comment: str, events: Iterable[dict[str, Any]], log: str) -> list[str]:
    """What the comment names and no event has, as it is written there. A quoted text can also be in the log of frooky."""
    events = list(events)
    pairs = {(key, _text(value)) for event in events for key, value in _leaves(event)}
    values = {value for _, value in pairs}
    comment, _, expected_log = comment.partition(EXPECTED_LOG)
    missing = [line.strip() for line in expected_log.splitlines() if line.strip() not in log]

    quoted_texts: list[str] = []

    def mark(match: re.Match[str]) -> str:
        quoted_texts.append(match[0])
        return chr(FIRST_MARK + len(quoted_texts) - 1)

    comment = QUOTED.sub(mark, comment)
    missing += [f"{method[0]} none ({len(found)} events)" for method, text in _labels(comment) if NO_EVENT.match(text) and (found := _events_of(method, events))]
    comment = NOT_AN_EVENT.sub("", comment)
    if name in OTHER_ON_EACH_DEVICE:
        comment = re.sub(OTHER_ON_EACH_DEVICE[name], "", comment)

    for method, text in _labels(comment):
        # At most an explanation is left behind the name if the method has no events.
        if not text or text.startswith((";", "(", ")")):
            continue
        found = _events_of(method, events)
        if not found:
            missing.append(method[0])
        elif (single := SINGLE_VALUE.fullmatch(text)) and _parsed(single[1]) not in {_text(value) for event in found for _, value in _leaves(event)}:
            missing.append(f"{method['name']} {single[1]}")
    comment = LABEL.sub(lambda label: f";{label[0].replace(',', ';')}", comment)
    for quoted in (quoted_texts[ord(character) - FIRST_MARK] for character in re.findall(f"[{MARKS}]", comment)):
        pattern = _pattern(_unquoted(quoted))
        if not any(pattern.fullmatch(value) for value in values) and not pattern.search(log):
            missing.append(quoted)
    for key, value in FIELD.findall(comment):
        value = _parsed(value.strip())
        if key not in values:
            missing.append(f"{key}:")
        # An abbreviated element has no `type`: `{max: 3}` for `{max: {type: NSNumber, value: 3}}`.
        elif not PROSE.match(value) and not any(pair_key in (key, "value") and _pattern(value).fullmatch(pair_value) for pair_key, pair_value in pairs):
            missing.append(f"{key}: {value}")
    missing += [number for numbers in NUMBERS.findall(comment) for number in re.findall(r"-?\d+(?:\.\d+)?", numbers) if _parsed(number) not in values]
    missing += [f"{word} {number}" for word, number in NUMBER.findall(FIELD.sub("", comment)) if word in values and _parsed(number) not in values]
    return list(dict.fromkeys(missing))
