"""Mistakes in a hook file that its JSON schema can't express, e.g. `min: 5, max: 1`. With them, a hook can never record or change what it says. The agent finds them too, but only once the app runs."""

from __future__ import annotations

import json
import re
from collections.abc import Iterator
from typing import Any

from .sdk_enums import settings_of

_MAX_MISTAKES = 5

_BOOLEANS = {"boolean", "bool", "_Bool", "BOOL", "Bool"}
_FLOATS = {"float", "double", "Float", "Double"}
_JAVA_INTEGERS = {"byte": 8, "short": 16, "int": 32, "long": 64}
# E.g. `int`, `uint8_t`, `Int` and `UInt32`.
_INTEGER = re.compile(r"(?P<unsigned>u?)int(?P<bits>8|16|32|64|)(?:_t)?|(?P<swift_unsigned>U?)Int(?P<swift_bits>8|16|32|64|)")
# A pointer that doesn't say how much it points to.
_VOID_POINTER = re.compile(r"(?:const\s+)?void(?:\s+const)?\s*\*(?:const|restrict|_Nullable|_Nonnull|\s)*")
_SWIFT_POINTER = re.compile(r"(?:Swift\.)?Unsafe(?:Mutable)?(?:RawPointer|Pointer<.+>)\??")
# The return types without a value that says that a call failed.
_WITHOUT_ERROR = {"void", "float", "double"}
_ROOT_CLASSES = {"javaClass": "java.lang.Object", "objcClass": "NSObject"}
_KINDS = {"javaClass": "java", "module": "native", "objcClass": "objc", "swiftType": "swift"}

# Of other languages, e.g. the inline flag `(?i)` or a named group of Python.
_NOT_JAVASCRIPT = re.compile(r"\(\?(?:[A-Za-z]+\)|P[<=>]|[#>|])")
_NOTHING_TO_REPEAT = re.compile(r"(?:^|[(|^$])(?P<first>[*+])|[*+?](?P<second>[*+])")


def check_hooks(config: dict[str, Any]) -> dict[str, Any]:
    mistakes = list(dict.fromkeys(_mistakes(config)))
    if mistakes:
        raise ValueError("; ".join(mistakes[:_MAX_MISTAKES]))
    return config


def _mistakes(config: dict[str, Any]) -> Iterator[str]:
    yield from _in_filter(config.get("settings", {}).get("callerFilter"), "settings.callerFilter")
    for type_name, definition in config.get("types", {}).items():
        yield from _in_type(definition, f"types.{type_name}")
    for i, collection in enumerate(config["hookCollections"]):
        location = f"hookCollections[{i}]"
        yield from _in_filter(collection.get("settings", {}).get("callerFilter"), f"{location}.settings.callerFilter")
        for key, root in _ROOT_CLASSES.items():
            if collection.get(key) == root and collection.get("includeSubclasses"):
                yield f"{location}: every class extends '{root}', so 'includeSubclasses: true' would hook the whole app. Name a class below it"
        for j, hook in enumerate(collection["hooks"]):
            yield from _in_hook(collection, hook, f"{location}.hooks[{j}]")


def _in_hook(collection: dict[str, Any], hook: Any, location: str) -> Iterator[str]:
    if isinstance(hook, list):
        yield from _in_filter(hook[1].get("callerFilter"), f"{location}.callerFilter")
    if not isinstance(hook, dict):
        return
    yield from _in_filter(hook.get("settings", {}).get("callerFilter"), f"{location}.settings.callerFilter")
    kind = next(kind for key, kind in _KINDS.items() if key in collection)
    params = hook.get("params", [])
    method = hook.get("method", "")
    if kind == "objc" and "params" in hook and "*" not in method and len(params) != method.count(":"):
        takes = method.count(":")
        yield f"{location}: '{method}' takes {takes or 'no'} {'argument' if takes == 1 else 'arguments'}{', one for each colon' if takes else ''}, but 'params' has {len(params)}"
    names = [_name_of(param) for param in params]
    # A parameter of Swift without a name has the one in the symbol of the method, which only the agent sees.
    all_named = kind != "swift" or None not in names
    for k, param in enumerate(params):
        param_location, settings, declared = f"{location}.params[{k}]", settings_of(param), _type_of(param)
        yield from _in_slice(settings, declared, names, param_location, "parameters of the hook", all_named=all_named)
        yield from _in_filter(settings.get("argFilter"), f"{param_location}.argFilter")
        if "set" in settings:
            yield from _in_set(settings["set"], declared, f"{param_location}.set", kind)
            # C writes to where the pointer points. In these languages, the caller has its own reference.
            if settings.get("direction") == "out" and kind in ("java", "objc"):
                yield f"{param_location}: 'set' has no effect with 'direction: out'. Leave out the direction, so that the method gets the value"
    if "returns" in hook:
        yield from _in_returns(kind, method, hook["returns"], f"{location}.returns")


def _in_returns(kind: str, method: str, returns: Any, location: str) -> Iterator[str]:
    settings = settings_of(returns)
    # Only a native hook declares the type.
    declared = _type_of(returns) if kind == "native" else ""
    if declared == "void" or method == "$init":
        what = "a 'void' function" if declared == "void" else "a constructor"
        for setting in ("returnFilter", "set", "decoder"):
            if setting in settings:
                yield f"{location}: {what} returns no value, so it can't have '{setting}'"
    else:
        yield from _in_filter(settings.get("returnFilter"), f"{location}.returnFilter")
        if "set" in settings:
            yield from _in_set(settings["set"], declared, f"{location}.set", kind)
    if settings.get("errno") and declared in _WITHOUT_ERROR:
        yield f"{location}: 'errno' has no effect with '{declared}', as only a returned -1 or NULL says that a call failed"


def _in_type(definition: Any, location: str) -> Iterator[str]:
    fields = definition.get("fields", []) if isinstance(definition, dict) else []
    names = [_name_of(field) for field in fields]
    if repeated := next((name for name in names if names.count(name) > 1), None):
        yield f"{location}: {names.count(repeated)} fields are called '{repeated}'. Give each one its own name"
        return
    for k, field in enumerate(fields):
        yield from _in_slice(settings_of(field), _type_of(field), names, f"{location}.fields[{k}]", "fields of the struct")


def _name_of(param: Any) -> str | None:
    if isinstance(param, dict):
        return param.get("name")
    return param[1] if isinstance(param, list) and len(param) > 1 and isinstance(param[1], str) else None


def _type_of(value: Any) -> str:
    declared = value[0] if isinstance(value, list) else value.get("type", "") if isinstance(value, dict) else value
    return declared.strip() if isinstance(declared, str) else ""


def _in_slice(settings: dict[str, Any], declared: str, names: list[str | None], location: str, kind: str, *, all_named: bool = True) -> Iterator[str]:
    """Also whether each name in a `slice` is the one of exactly one of the parameters or the fields next to it."""
    if "slice" not in settings:
        return
    for role, name in settings["slice"].items():
        if not isinstance(name, str):
            continue
        setting = f"{location}: 'slice.{role}: {name}'"
        if name == "$ret" and kind.startswith("parameter"):
            if settings.get("direction") != "out":
                yield f"{setting} needs 'direction: out', as the return value only exists after the call"
        elif names.count(name) > 1:
            yield f"{setting} names {names.count(name)} {kind}. Give each one its own name"
        elif name not in names and all_named:
            known = ", ".join(str(other) for other in names if other)
            yield f"{setting} names none of the {kind}" + (f", only {known}" if known else "")
    if "length" in settings["slice"]:
        if settings.get("decoder") == "nullTerminatedArray":
            yield f"{location}: the 'nullTerminatedArray' ends at NULL, so its 'slice' can't have a 'length'"
    elif _SWIFT_POINTER.fullmatch(declared) or (_VOID_POINTER.fullmatch(declared) and "decoder" not in settings):
        yield f"{location}: the 'slice' of a '{declared}' needs a 'length', as this pointer doesn't say how much it points to"


def _in_filter(condition: Any, location: str) -> Iterator[str]:
    if not isinstance(condition, dict):
        return
    if "not" in condition:
        yield from _in_filter(condition["not"], f"{location}.not")
    for name, of_field in condition.get("fields", {}).items():
        yield from _in_filter(of_field, f"{location}.fields.{name}")
    if "min" in condition and "max" in condition and condition["min"] > condition["max"]:
        yield f"{location}: 'min: {condition['min']}' is greater than 'max: {condition['max']}', so no value matches"
    if "matches" in condition and (problem := _regex_problem(condition["matches"])):
        yield f"{location}.matches: '{condition['matches']}' is no regular expression of JavaScript: {problem}"


def _regex_problem(pattern: str) -> str | None:
    """Only what every engine of JavaScript rejects, as the host has none to ask."""
    # The patterns below take the square of the length.
    if len(pattern) > 1000:
        return None
    # An escaped character and a class are one character each. `[]` and `[^]` are whole classes.
    reduced = re.sub(r"\\.|\[(?:\\.|[^\]\\])*\]", "x", pattern, flags=re.DOTALL)
    if other := _NOT_JAVASCRIPT.search(reduced):
        advice = ". Write '(?<' for a named group" if other[0] == "(?P<" else ". To ignore the case of a letter, write both forms, e.g. '[Tt]oken'" if re.search(r"i.*\)", other[0]) else ""
        return f"it has no '{other[0]}'{advice}"
    if "[" in reduced:
        return "a '[' isn't closed"
    if reduced.endswith("\\"):
        return "nothing follows the last '\\'"
    depth = 0
    for character in reduced:
        depth += {"(": 1, ")": -1}.get(character, 0)
        if depth < 0:
            return "a ')' has no '('"
    if depth > 0:
        return "a '(' isn't closed"
    if repeated := _NOTHING_TO_REPEAT.search(reduced):
        return f"there is nothing that '{repeated['first'] or repeated['second']}' can repeat. '.*' stands for any text"
    return None


def _in_set(value: Any, declared: str, location: str, kind: str) -> Iterator[str]:
    yield from _in_bytes(value, location)
    is_memory = declared.endswith("*") or (kind == "java" and declared == "byte[]")
    if is_memory and isinstance(value, dict) and len(value) == 1 and isinstance(digits := next(iter(value.values())), int) and (encoding := next(iter(value))) in ("hex", "base64"):
        yield f"{location}.{encoding}: write the digits in quotes, as {digits} is a number in YAML"
    elif needed := _needed_value(value, declared, kind):
        shown = json.dumps(value, ensure_ascii=False)
        yield f"{location}: a '{declared}' needs {needed}, not {shown if len(shown) <= 40 else shown[:40] + '...'}"


def _in_bytes(value: Any, location: str) -> Iterator[str]:
    if isinstance(value, list):
        for i, element in enumerate(value):
            yield from _in_bytes(element, f"{location}[{i}]")
    if not isinstance(value, dict):
        return
    if len(value) != 1 or not isinstance(next(iter(value.values())), str):
        for name, element in value.items():
            yield from _in_bytes(element, f"{location}.{name}")
        return
    encoding, text = next(iter(value.items()))
    text = re.sub(r"\s+", "", text)
    problem = None
    if encoding == "hex":
        digits = re.sub(r"^0?[xX]", "", text)
        problem = "has a character that isn't a hex digit" if re.search(r"[^0-9a-fA-F]", digits) else "has an odd number of digits" if len(digits) % 2 else None
    elif encoding == "base64":
        problem = None if _is_base64(text) else "isn't valid Base64"
    if problem:
        yield f"{location}.{encoding}: '{next(iter(value.values()))}' {problem}"


def _is_base64(text: str) -> bool:
    data = text.rstrip("=")
    padding = len(text) - len(data)
    if padding > 2 or (padding and len(text) % 4) or len(data) % 4 == 1:
        return False
    return re.fullmatch(r"[A-Za-z0-9+/]*|[A-Za-z0-9_-]*", data) is not None


def _needed_value(value: Any, declared: str, kind: str) -> str | None:
    """What `set` needs for a type if the value isn't that. None also for a type that only the agent knows."""
    if declared in _BOOLEANS:
        return None if isinstance(value, bool) else "true or false"
    # The agent takes the type of the method itself, and not the declared one.
    if kind == "objc":
        return None
    is_number = isinstance(value, (int, float)) and not isinstance(value, bool)
    if kind == "java" and declared in ("Float", "Double"):
        return None if value is None or is_number else "a number or null"
    if declared in _FLOATS:
        return None if is_number else "a number"
    if kind == "java" and declared == "char":
        return None if isinstance(value, str) and len(value) == 1 else "a text of one character"
    if kind == "java" and declared in ("java.lang.String", "String"):
        return None if value is None or isinstance(value, str) else "a text or null"
    if kind == "java" and declared == "byte[]":
        return "a list of numbers, { hex: ... }, { base64: ... } or null" if isinstance(value, (str, int, float)) else None
    # C also takes `true` as 1.
    if (isinstance(value, bool) and kind == "native") or not (limits := _integer_limits(declared, kind)):
        return None
    low, high = limits
    if is_number and float(value).is_integer() and low <= value <= high:
        return None
    return f"a whole number from {low} to {high}"


def _integer_limits(declared: str, kind: str) -> tuple[int, int] | None:
    unsigned = False
    bits = _JAVA_INTEGERS.get(declared) if kind == "java" else None
    if kind != "java" and (found := _INTEGER.fullmatch(declared)):
        is_swift = found["swift_bits"] is not None
        unsigned = bool(found["swift_unsigned"] if is_swift else found["unsigned"])
        bits = int((found["swift_bits"] if is_swift else found["bits"]) or (64 if is_swift else 32))
    if bits is None:
        return None
    # An unsigned number of 64 bits can also be written as a negative one, e.g. -1 for all bits.
    low = 0 if unsigned and bits < 64 else -(2 ** (bits - 1))
    return low, 2**bits - 1 if unsigned else 2 ** (bits - 1) - 1
