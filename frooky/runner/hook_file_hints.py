"""Hints for common mistakes in a hook file, for which the errors of the JSON schema don't say what to write instead."""

from __future__ import annotations

import difflib
import json
import re
from typing import Any

# The settings that only a single value can have, and which values.
_VALUE_SETTINGS = {
    "decoder": "a parameter, a return value or an entry in 'types'",
    "direction": "a parameter",
    "slice": "a parameter",
    "argFilter": "a parameter",
    "returnFilter": "a return value",
    "set": "a parameter or a return value",
    "errno": "the return value of a native hook",
}
_OTHER_FILTER = {"argFilter": "returnFilter", "returnFilter": "argFilter"}

OLD_FORMAT = "this is the format of frooky 0.2 and earlier, which has changed since. Write the hooks as described in https://github.com/frooky-org/frooky/blob/main/docs/hook-files.md"

_COLLECTION_PLATFORMS = {"javaClass": "Android", "objcClass": "iOS", "swiftType": "iOS"}
_INSTALL_EARLY = "'installEarly' is only for native hooks on Android"
# The settings that hooks of a platform can't use. On iOS, that is also true for native hooks.
_UNUSABLE_SETTINGS = {
    "Android": {"installEarly": _INSTALL_EARLY, "nativeStackTrace": "'nativeStackTrace' isn't for Java hooks, use 'javaStackTrace' here"},
    "iOS": {"installEarly": _INSTALL_EARLY, "javaStackTrace": "'javaStackTrace' is only for Android, use 'nativeStackTrace' here"},
}


def has_old_format(config: Any) -> bool:
    """E.g. `{"category": "CRYPTO", "hooks": [{"class": "javax.crypto.Cipher", "methods": ["doFinal"]}]}`."""
    return isinstance(config, dict) and {"category", "hooks"} <= config.keys()


def resolve_ref(schema: dict[str, Any], node: dict[str, Any]) -> dict[str, Any]:
    while "$ref" in node:
        node = schema["definitions"][node["$ref"].removeprefix("#/definitions/")]
    return node


def _params_without_brackets(config: Any, err) -> str | None:
    """The hint for `params: [int, fd, { decoder: fd }]`, which lists a type, a type and settings without a type."""
    path = list(err.absolute_path)
    if path[-2:-1] != ["params"] or {"type", "name"} & err.instance.keys():
        return None
    index = path.pop()
    params = config
    for key in path:
        params = params[key]
    before = params[:index]
    settings = f"{{ {next(iter(err.instance))}: ... }}"
    if index in (1, 2) and index == len(params) - 1 and all(isinstance(param, str) for param in before):
        return f"a parameter with a name or settings needs its own brackets, i.e. params: [[{', '.join(map(_yaml_type, before))}, {settings}]]"
    return f"a parameter with a name or settings needs its own brackets, e.g. [int, fd, {settings}]"


def _platform_of(collection: dict[str, Any]) -> str | None:
    """None for native hooks, which both platforms have."""
    return next((platform for key, platform in _COLLECTION_PLATFORMS.items() if key in collection), None)


def _platform_hints(config: Any, collection: dict[str, Any], err) -> list[str]:
    if err.validator not in ("not", "additionalProperties") or not isinstance(err.instance, dict):
        return []
    platform = _platform_of(collection)
    if platform and err.validator == "not" and len(err.absolute_path) == 2:
        key = next(key for key in _COLLECTION_PLATFORMS if key in collection)
        metadata = config.get("metadata")
        declared = metadata.get("platform", platform) if isinstance(metadata, dict) else platform
        if declared != platform:
            return [f"'{key}' is only for {platform}, but 'metadata' says 'platform: {declared}'"]
        others = (key for each in config["hookCollections"] if isinstance(each, dict) for key in _COLLECTION_PLATFORMS if key in each and _COLLECTION_PLATFORMS[key] != platform)
        # Without one, only `metadata` is wrong, which the schema then can't read the platform from.
        other = next(others, None)
        return [f"'{key}' is only for {platform}, and '{other}' in the same file only for {_COLLECTION_PLATFORMS[other]}. Write a hook file for each platform"] if other else []
    # The schema only restricts the settings of native hooks in a file for iOS.
    unusable = _UNUSABLE_SETTINGS[platform or "iOS"] if platform or err.validator == "not" else {}
    return [hint for key, hint in unusable.items() if key in err.instance]


def _misplaced_include_subclasses(config: Any, path: list[Any]) -> str:
    in_collection = path[:1] == ["hookCollections"] and len(path) > 1
    if in_collection and len(path) == 2:
        return "'includeSubclasses' is only for 'javaClass', 'objcClass' and 'swiftType' collections"
    collection = config["hookCollections"][path[1]] if in_collection else {}
    if key := next((key for key in ("javaClass", "objcClass", "swiftType") if key in collection), None):
        return f"'includeSubclasses' belongs on the hook collection, next to '{key}', not here"
    where = "in 'settings'" if "settings" in path else "here"
    return f"'includeSubclasses' belongs on a 'javaClass', 'objcClass' or 'swiftType' hook collection, not {where}"


def _misplaced_settings(schema: dict[str, Any], config: Any, err) -> list[str]:
    """Where the settings belong that the schema only calls unexpected."""
    if err.validator != "additionalProperties" or not isinstance(err.instance, dict):
        return []
    allowed = err.schema["properties"]
    if "includeSubclasses" in err.instance and "includeSubclasses" not in allowed:
        return [_misplaced_include_subclasses(config, list(err.absolute_path))]
    hook_settings = resolve_ref(schema, schema["properties"]["settings"])["properties"]
    own_settings = resolve_ref(schema, allowed.get("settings", {})).get("properties", {})
    hints = []
    for key in err.instance:
        if key in allowed:
            continue
        if key in own_settings:
            if hint := _params_without_brackets(config, err):
                return [hint]
            hints.append(f"'{key}' belongs in 'settings', i.e. {{ settings: {{ {key}: ... }} }}")
        elif (other := _OTHER_FILTER.get(key)) in allowed:
            hints.append(f"'{key}' is a setting of {_VALUE_SETTINGS[key]}, use '{other}' here")
        elif key in ("length", "offset") and "slice" in allowed:
            hints.append(f"'{key}' belongs in 'slice', i.e. {{ slice: {{ {key}: {_yaml(err.instance[key])} }} }}")
        elif key in _VALUE_SETTINGS:
            hints.append(f"'{key}' is a setting of {_VALUE_SETTINGS[key]}, not possible here")
        elif key in hook_settings:
            hints.append(f"'{key}' is a setting of a hook, a hook collection or the file, not possible here")
    return hints


_LIMITS = ("maxLength", "maxItems", "maxDepth", "maxBytesRead", "byteFormat", "objectId")
_SLICE_KEYS = {**dict.fromkeys(("len", "size", "count"), "length"), **dict.fromkeys(("start", "from", "begin"), "offset")}


def _slice_hints(err) -> list[str]:
    path, value = list(err.absolute_path), err.instance
    if path[-1] == "slice":
        if err.validator == "additionalProperties":
            unknown = next(key for key in value if key not in err.schema["properties"])
            if unknown in _VALUE_SETTINGS or unknown in _LIMITS:
                return [f"'{unknown}' belongs next to 'slice', not in it"]
            return [f"'{unknown}' is called '{_SLICE_KEYS[unknown]}'" if unknown in _SLICE_KEYS else f"'slice' has no '{unknown}', only an 'offset' and the 'length' from there"]
        if isinstance(value, list) and len(value) == 2:
            return [f"'slice' names its values, i.e. slice: {{ offset: {_yaml(value[0])}, length: {_yaml(value[1])} }}"]
        return [f"'slice' needs a length, an offset or both, e.g. slice: {{ length: {_yaml(value) if type(value) in (str, int) else 'len'} }}"]
    if path[-2:-1] != ["slice"] or err.validator not in ("type", "pattern"):
        return []
    if path[0] == "types" and "fields" not in path:
        return [f"'{path[-1]}' needs a number here, as a type has no parameters"]
    if isinstance(value, str) and value.isdecimal():
        return [f"a number has no quotes, i.e. {path[-1]}: {value}"]
    calculates = isinstance(value, str) and re.search(r"[-+*/(]", value)
    return [f"'{path[-1]}' needs the name of a parameter, a whole number or $ret, not {json.dumps(value)}" + (". frooky doesn't calculate with them" if calculates else "")]


def _spelling_hints(err) -> list[str]:
    """For a key that looks like one of those that are possible."""
    if err.validator != "additionalProperties":
        return []
    allowed = err.schema["properties"]
    by_letters = {name.lower(): name for name in allowed}
    hints = []
    for key in err.instance:
        close = [] if key in allowed else difflib.get_close_matches(re.sub(r"[_-]", "", key).lower(), by_letters, n=1, cutoff=0.75)
        hints += [f"'{key}' is unknown, did you mean '{by_letters[name]}'?" for name in close]
    return hints


_CONSTANTS_EXAMPLES = {
    "constant": ("{ constant: { AF_INET: 2 } }", "{ constant: { enum: LAPolicy } }", '{ constant: { names: "*_MODE" } }'),
    "bitmask": ("{ bitmask: { O_CREAT: 0x40 } }", "{ bitmask: { enum: NSDataWritingOptions } }", '{ bitmask: { names: "FLAG_*" } }'),
}


def _takes_a_class(config: Any, collection: Any, err) -> bool:
    """Whether `constant` and `bitmask` can have the constants of a Java class here."""
    if err.absolute_path[0] != "types":
        return "javaClass" in collection
    definition = config["types"][err.absolute_path[1]]
    # The other forms are the name of another C type and a C struct.
    return isinstance(definition, dict) and "fields" not in definition


def _missing_constants(config: Any, collection: Any, err) -> list[str]:
    """The schema only lists the other decoders for a `constant` or `bitmask` alone, and only wants numbers in their map."""
    if list(err.absolute_path)[-3:-2] == ["decoder"] and err.validator == "type" and isinstance(err.instance, (str, list)):
        if err.absolute_path[-1] == "enum" and isinstance(err.instance, str):
            return ["'enum' is only for iOS hooks: a Java hook takes the constants of a class, e.g. { class: javax.crypto.Cipher }"]
        if err.absolute_path[-1] in ("class", "names", "fields") and not _takes_a_class(config, collection, err):
            option = "'fields' is called 'names' and" if err.absolute_path[-1] == "fields" else f"'{err.absolute_path[-1]}'"
            return [f"{option} is only for Java hooks: on iOS, name an enum of Apple's, e.g. {{ enum: LAPolicy }}, or write the names and values, e.g. {{ AF_INET: 2 }}"]
    if err.validator != "enum" or err.absolute_path[-1] != "decoder" or err.instance not in list(_CONSTANTS_EXAMPLES):
        return []
    names, enum, _ = _CONSTANTS_EXAMPLES[err.instance]
    if err.absolute_path[0] == "types":
        return [f"'{err.instance}' needs the names and values here, e.g. {names}, or on iOS an enum of Apple's, e.g. {enum}"]
    if "module" in collection:
        return [f"'{err.instance}' of a native hook needs the names and values, e.g. {names}, or on iOS an enum of Apple's, e.g. {enum}"]
    return [f"'{err.instance}' needs an enum of Apple's here, as 'returns' has no type, e.g. {enum}, or the names and values, e.g. {names}"]


def _constant_names_hints(err) -> list[str]:
    """For a list of `names` without an entry, or with one that can't be the name of a constant."""
    path = list(err.absolute_path)
    if path[-3:-2] == ["decoder"] and path[-1] == "names" and err.validator == "minItems":
        return ["'names' needs at least one name or pattern, e.g. names: [GET_META_DATA, \"GET_*S\"]"]
    if path[-4:-3] == ["decoder"] and path[-2] == "names" and isinstance(path[-1], int):
        return [f"{json.dumps(err.instance, ensure_ascii=False)} can't be the name of a constant. An entry is a name or a pattern of letters, digits, '_', '$' and '*', e.g. GET_META_DATA or \"GET_*S\""]
    return []


_DECODERS_WITHOUT_OPTIONS = ("string", "hex", "sha256", "elements", "utf16", "nullTerminatedArray", "fd")


def _decoder_hints(err) -> list[str]:
    path, value = list(err.absolute_path), err.instance
    if path[-1] == "decoder" and value in ("hashCode", "objectId"):
        return ["the id of an object is a setting, next to any decoder, i.e. { objectId: true }"]
    if path[-1] == "decoder" and value == "base64":
        return ["frooky has no decoder for Base64, as an event shows what the app passes. Leave it out, and hook the method that decodes the text, e.g. 'decode' of android.util.Base64, to see what it returns"]
    if path[-1] == "decoder" and value in ("call", "getters"):
        renamed = "" if value == "call" else "'getters' is called 'call'. "
        return [f"{renamed}'call' needs the methods to call, e.g. {{ call: [getName, isAdmin] }}"]
    if path[-1] == "decoder" and err.validator == "additionalProperties" and "getters" in value:
        return ["'getters' is called 'call', e.g. { call: [getName, isAdmin] }"]
    if path[-1] == "decoder" and err.validator == "additionalProperties" and "call" in value and "call" not in err.schema["properties"]:
        return ["'call' is only for objects, and a value of C has no methods. Use 'fields' for the fields of a struct"]
    if path[-1] == "decoder" and err.validator == "additionalProperties" and (plain := next((name for name in value if name in _DECODERS_WITHOUT_OPTIONS), None)):
        return [f"'{plain}' has no options, and settings are next to the decoder, e.g. {{ decoder: {plain}, maxLength: 20 }}"]
    if path[-1] == "decoder" and err.validator == "additionalProperties" and len(value) > 1:
        return [f"a value has one decoder, not {' and '.join(f"'{name}'" for name in value)}. Only 'fields' and 'call' can be combined"]
    if path[-2:-1] == ["decoder"] and path[-1] in _CONSTANTS_EXAMPLES and err.validator == "additionalProperties" and "fields" in value:
        return [f"'fields' is called 'names' here, e.g. {_CONSTANTS_EXAMPLES[path[-1]][2]}"]
    return []


# The constants of system calls that frooky knows, and the decoder that takes them.
_SYSTEM_CONSTANTS = {
    **dict.fromkeys(("openFlags", "mmapProt", "mmapFlags", "dlopenFlags", "socketType"), "bitmask"),
    "socketDomain": "constant",
}


def _system_constants_hints(collection: Any, err) -> list[str]:
    """For the name of system constants, or `sockaddr`, that isn't the option of its decoder."""
    path, value = list(err.absolute_path), err.instance
    is_option = path[-2:] in (["decoder", "constant"], ["decoder", "bitmask"])
    if not isinstance(value, str) or not (path[-1] == "decoder" or is_option):
        return []
    has_values_of_c = path[0] == "types" or "module" in collection or "objcClass" in collection
    if value == "sockaddr" and has_values_of_c and not is_option:
        return ["'sockaddr' is a type, not a decoder. Declare the parameter as `struct sockaddr *`, and frooky shows the address"]
    if value not in _SYSTEM_CONSTANTS:
        return []
    if not has_values_of_c:
        return [f"the constants '{value}' are only for native and Objective-C hooks"]
    return [f"'{value}' are constants, not a decoder of their own, i.e. {{ decoder: {{ {_SYSTEM_CONSTANTS[value]}: {value} }} }}"] if not is_option else [f"'{value}' needs '{_SYSTEM_CONSTANTS[value]}', i.e. {{ {_SYSTEM_CONSTANTS[value]}: {value} }}"]


def _types_hints(err) -> list[str]:
    path, value = list(err.absolute_path), err.instance
    if path[0] != "types":
        return []
    if len(path) == 1 and err.validator == "pattern" and "*" in value:
        if "." in value:
            return [f"'{value}' is a pattern, which 'types' doesn't take: name each class, or a class or an interface that all of them extend or implement"]
        return [f"'{value}' is a pointer: name the type that it points to, e.g. {_yaml_type(value.split('*')[0].strip())}"]
    if len(path) == 4 and path[2] == "fields" and isinstance(value, str):
        return [f"a field of a C struct has a type and a name, e.g. [int, {_yaml(value)}]. The fields of a Java class are a decoder, i.e. {{ decoder: {{ fields: [{_yaml(value)}] }} }}"]
    if len(path) == 2 and err.validator == "additionalProperties" and "call" in value:
        return ["'call' is a decoder, i.e. { decoder: { call: [...] } }"]
    return []


def _split_type_hints(config: Any, err) -> list[str]:
    """For a type with a comma and without quotes, whose parts YAML reads as several entries of a list."""
    values = config
    for key in err.absolute_path:
        values = values[key]
    # A split type has few parts, and the search takes the cube of their number.
    if not isinstance(values, list) or len(values) > 50:
        return []
    for start, first in enumerate(values):
        for end in range(start + 2, len(values) + 1):
            parts = values[start:end]
            if all(isinstance(part, str) for part in parts) and not _is_balanced(first) and _is_balanced(", ".join(parts)):
                return [f"YAML splits a type at its comma, so quote it: {json.dumps(', '.join(parts), ensure_ascii=False)}"]
    return []


def _is_balanced(name: str) -> bool:
    return name.count("(") == name.count(")") and name.count("<") == name.count(">")


def _yaml(value: Any) -> str:
    if isinstance(value, str):
        plain = re.fullmatch(r"[A-Za-z_/$][\w./$-]*", value) and value not in ("true", "false", "null")
        return value if plain else json.dumps(value, ensure_ascii=False)
    return json.dumps(value) if isinstance(value, (bool, int, float)) else "..."


def _yaml_type(name: str) -> str:
    # In `const char *`, the `*` needs no quotes: it is only syntax at the start of a value.
    return name if re.fullmatch(r"[A-Za-z_$][\w.$]*(?: [\w.$]+)*(?: \*+)?", name) else _yaml(name)


def _first_setting(settings: Any, default: str) -> str:
    for key, value in settings.items() if isinstance(settings, dict) else ():
        return f"{{ {key}: {_yaml(value)} }}"
    return default


_CONDITIONS = ("equals", "min", "max", "startsWith", "contains", "matches", "fields", "not")


def _filter_hints(err) -> list[str]:
    path = list(err.absolute_path)
    if not any(part in ("argFilter", "returnFilter", "callerFilter") for part in path):
        return []
    key = path[-1]
    value = err.instance
    if key == "fields" and "callerFilter" not in path and err.validator == "type" and not isinstance(value, dict):
        return ["'fields' in a filter maps each field name to a condition, e.g. fields: { forMainFrame: { equals: true } }"]
    if key not in ("argFilter", "returnFilter", "callerFilter", "not") and path[-2:-1] != ["fields"]:
        return []
    if err.validator == "type" and not isinstance(value, dict):
        if isinstance(value, list) and value and all(type(item) in (str, int) for item in value):
            pattern = "|".join(re.escape(str(item)) for item in value).replace("'", "''")
            return [f"'{key}' takes one condition. For one of several values: {key}: {{ matches: '^({pattern})$' }}"]
        others = "'min' and 'max'" if type(value) in (int, float) else "'startsWith', 'contains' or 'matches'"
        return [f"'{key}' needs a condition, e.g. {key}: {{ equals: {_yaml(value)} }}, or {others} instead of 'equals'"]
    if err.validator == "additionalProperties" and isinstance(value, dict):
        if "callerFilter" in path and ("fields" in value or "field" in value):
            return ["'fields' is only for 'argFilter' and 'returnFilter': 'callerFilter' compares the caller's name"]
        if "field" in value and "callerFilter" not in path:
            return ["'field' is called 'fields', e.g. { fields: { forMainFrame: { equals: true } } }"]
        if len(conditions := [name for name in _CONDITIONS if name in value]) > 1:
            names = " and ".join(f"'{name}'" for name in conditions)
            return [f"'{key}' takes one condition, not {names}. Only 'min' and 'max' of an 'argFilter' or a 'returnFilter' can be combined"]
    return []


def _returns_hints(collection: dict[str, Any], err) -> list[str]:
    if err.absolute_path[-1] != "returns":
        return []
    value = err.instance
    if "module" in collection:
        if not isinstance(value, dict) or "type" in value:
            return []
        settings = _first_setting(value.get("settings", value), "{ decoder: hex }")
        return [f"a native hook needs the type of the return value, e.g. returns: [int, {settings}]"]
    if isinstance(value, str):
        if value in ("string", "hex", "sha256", "constant", "bitmask", "fields", "elements"):
            if value in _CONSTANTS_EXAMPLES and "javaClass" not in collection:
                return [f"a decoder is a setting, and '{value}' needs an enum of Apple's here, e.g. returns: {{ decoder: {_CONSTANTS_EXAMPLES[value][1]} }}"]
            return [f"a decoder is a setting, i.e. returns: {{ decoder: {value} }}"]
        settings = "{ decoder: hex }"
    elif isinstance(value, list):
        settings = _first_setting(value[-1] if value else None, "{ decoder: hex }")
    elif isinstance(value, dict) and {"type", "name"} & value.keys():
        settings = _first_setting(value.get("settings"), "{ decoder: hex }")
    else:
        return []
    return [f"frooky finds the return type of a method itself, so 'returns' only has settings, e.g. returns: {settings}"]


def _swift_type_hints(collection: dict[str, Any], err) -> list[str]:
    key = next((key for key in ("swiftClass", "swiftStruct", "swiftEnum") if key in collection), None) if len(err.absolute_path) == 2 else None
    return [f"'{key}' is called 'swiftType', for a class, a struct or an enum, i.e. swiftType: {_yaml(collection[key])}"] if key else []


def _hook_name_hints(collection: dict[str, Any], err) -> list[str]:
    path, hook = list(err.absolute_path), err.instance
    # A hook, or its name in the short form with settings.
    if len(path) not in (4, 5) or path[2] != "hooks" or path[4:] not in ([], [0]) or not isinstance(hook, dict):
        return []
    if "objcClass" in collection and len(hook) == 1 and list(hook.values()) == [None]:
        return [f"YAML reads a selector that ends with ':' as a key, so quote it: \"{next(iter(hook))}:\""]
    if "module" in collection and "method" in hook and not {"symbol", "offset"} & hook.keys():
        return ["a native hook names its function with 'symbol', not 'method'"]
    if "module" not in collection and "symbol" in hook and "method" not in hook:
        return ["'symbol' is only for native hooks: name the method with 'method'"]
    return []


def _metadata_hints(err) -> list[str]:
    if list(err.absolute_path) != ["metadata"]:
        return []
    if err.validator == "type":
        return ["'metadata' needs fields, e.g. metadata: { name: My hooks }, or remove it"]
    if err.validator != "additionalProperties":
        return []
    unknown = [key for key in err.instance if key not in err.schema["properties"]]
    names = ", ".join(f"'{key}'" for key in unknown)
    example = f"custom: {{ {unknown[0]}: ... }}"
    return [f"{names} {'is no field' if len(unknown) == 1 else 'are no fields'} of 'metadata'. Check the spelling, or put own fields into 'custom', i.e. {example}"]


def reserved_decoder_hint(err) -> str | None:
    """The message for a decoder with a `/` in its name, which no decoder of frooky has."""
    if not err.absolute_path or err.absolute_path[-1] != "decoder":
        return None
    names = [err.instance] if isinstance(err.instance, str) else list(err.instance) if isinstance(err.instance, dict) else []
    reserved = next((name for name in names if isinstance(name, str) and "/" in name), None)
    if reserved is None:
        return None
    return f"'{reserved}' is no decoder of frooky: a name with '/' is reserved for decoders that frooky doesn't include, which this version doesn't support"


def hints_of(schema: dict[str, Any], config: Any, err) -> list[str]:
    """What to write instead, or nothing if the error itself has to say it."""
    if not err.absolute_path:
        return [OLD_FORMAT] if has_old_format(config) else []
    path = list(err.absolute_path)
    collection = config["hookCollections"][path[1]] if path[0] == "hookCollections" and len(path) > 1 else {}
    in_collection = isinstance(collection, dict) and bool(collection)
    return (
        _metadata_hints(err)
        or _split_type_hints(config, err)
        or _filter_hints(err)
        or _slice_hints(err)
        or _types_hints(err)
        or _decoder_hints(err)
        or (in_collection and (_swift_type_hints(collection, err) or _platform_hints(config, collection, err) or _returns_hints(collection, err) or _hook_name_hints(collection, err)))
        or _system_constants_hints(collection, err)
        or _missing_constants(config, collection, err)
        or _constant_names_hints(err)
        or _misplaced_settings(schema, config, err)
        or _spelling_hints(err)
        or ([f"'{path[-1]}' has no value"] if err.instance is None and err.validator == "type" and isinstance(path[-1], str) else [])
    )
