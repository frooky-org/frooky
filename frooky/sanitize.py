from __future__ import annotations

import re
from typing import Any

# Half of a surrogate pair, which a string of the app can have on its own. No terminal can show it, and writing it raises an error.
LONE_SURROGATES = r"\ud800-\udfff"
# They break lines too, and rich takes very long to wrap many of them.
LINE_SEPARATORS = r"\u2028\u2029"
# C0 and C1 control characters (e.g. ESC, CSI) that can inject terminal escape sequences such as OSC 52.
_CONTROL = re.compile(rf"[\x00-\x1f\x7f-\x9f{LINE_SEPARATORS}{LONE_SURROGATES}]")
# Same without tab and line feed, for multi-line text.
_CONTROL_EXCEPT_LINES = re.compile(rf"[\x00-\x08\x0b-\x1f\x7f-\x9f{LINE_SEPARATORS}{LONE_SURROGATES}]")


def escaped(match: re.Match[str]) -> str:
    code = ord(match.group())
    return f"\\x{code:02x}" if code <= 0xFF else f"\\u{code:04x}"


def escape_controls(text: str, keep_lines: bool = False) -> str:
    pattern = _CONTROL_EXCEPT_LINES if keep_lines else _CONTROL
    return pattern.sub(escaped, text)


def escape_strings(value: Any) -> Any:
    if isinstance(value, str):
        return escape_controls(value)
    if isinstance(value, dict):
        return {escape_strings(key): escape_strings(item) for key, item in value.items()}
    if isinstance(value, list):
        return [escape_strings(item) for item in value]
    return value
