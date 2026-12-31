from __future__ import annotations

import io
import json
import logging
import math
import re
from functools import cache
from importlib.resources import files
from pathlib import Path
from typing import Any

import frida
import yaml
from jsonschema import Draft7Validator

from .feed import Feed
from .hook_file_hints import hints_of, reserved_decoder_hint
from .messages import create_log_handler, create_user_script_message_handler
from .sdk_enums import resolve_enums, settings_of
from .set_values import mark_large_integers

logger = logging.getLogger(__name__)

# Bridges shared with -l scripts by module and global name; see agent/src/<platform>/platform.ts.
AGENT_BRIDGES = {
    "android": {"frida-java-bridge": "Java"},
    "ios": {"frida-objc-bridge": "ObjC", "frida-swift-bridge": "Swift"},
}
# Left as require() calls, which frooky resolves in load_user_scripts().
BRIDGE_MODULES = [module for bridges in AGENT_BRIDGES.values() for module in bridges]


def compile_user_script(script_path: Path) -> str:
    compiler = frida.Compiler()
    diagnostics: list[Any] = []
    compiler.on("diagnostics", lambda d: diagnostics.extend(d))
    try:
        return compiler.build(
            str(script_path.resolve()),
            bundle_format="iife",
            type_check="none",
            externals=BRIDGE_MODULES,
        )
    except Exception as err:
        errors = "; ".join(d.get("text", "") for d in diagnostics if d.get("text"))
        raise ValueError(f"Failed to compile {script_path.name}: {errors or err}") from err


def uses_bridge(source: str, module: str, global_name: str) -> bool:
    return f'"{module}"' in source or re.search(rf"\b{global_name}\b", source) is not None


def uses_agent_bridge(source: str, platform: str) -> bool:
    return any(uses_bridge(source, module, global_name) for module, global_name in AGENT_BRIDGES.get(platform, {}).items())


_YAML_TAG = "tag:yaml.org,2002:"
# YAML 1.2 core schema scalars, matching the hook-file JSON schema and editor validators.
_YAML_SCALARS = {
    "bool": (r"true|True|TRUE|false|False|FALSE", "tTfF"),
    "int": (r"[-+]?[0-9]+|0o[0-7]+|0x[0-9a-fA-F]+", "-+0123456789"),
    "float": (r"[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN)", "-+0123456789."),
}


def _construct_int(loader: yaml.Loader, node: yaml.ScalarNode) -> int:
    value = loader.construct_scalar(node)
    if value.startswith("0x"):
        return int(value, 16)
    if value.startswith("0o"):
        return int(value[2:], 8)
    # Leading zeros are decimal in YAML 1.2 (no octal `012`).
    return int(value, 10)


def _hook_file_loader() -> type[yaml.SafeLoader]:
    """Safe YAML 1.2 loader; PyYAML defaults to YAML 1.1 where `on`/`off`/`yes`/`no`, `012`, and dates collide with hook names and offsets."""
    base: Any = getattr(yaml, "CSafeLoader", yaml.SafeLoader)
    replaced = {_YAML_TAG + name for name in (*_YAML_SCALARS, "timestamp", "merge", "value")}

    class HookFileLoader(base):
        def construct_object(self, node, deep=False):
            # Reject YAML aliases (*name) to prevent exponential expansion and self-referential graphs.
            if node in self.constructed_objects or node in self.recursive_objects:
                raise yaml.constructor.ConstructorError(None, None, "this value is repeated with an alias (*name), which hook files can't use: quote a value that starts with `*`", node.start_mark)
            return super().construct_object(node, deep)

        def construct_mapping(self, node, deep=False):
            # YAML forbids a repeated key, but PyYAML keeps the last value and drops the others.
            lines: dict[str, int] = {}
            for key_node, _ in node.value:
                if not isinstance(key_node, yaml.ScalarNode):
                    continue
                # A key is text, as in JSON, also `1`, `true` or `~`.
                key_node.tag = _YAML_TAG + "str"
                key, line = key_node.value, key_node.start_mark.line + 1
                if key in lines:
                    problem = f"'{key}' is set twice in the same block, first on line {lines[key]}. Remove one, or start a new list entry with `- `"
                    raise yaml.constructor.ConstructorError(None, None, problem, key_node.start_mark)
                lines[key] = line
            return super().construct_mapping(node, deep)

    HookFileLoader.yaml_implicit_resolvers = {first: [(tag, pattern) for tag, pattern in resolvers if tag not in replaced] for first, resolvers in base.yaml_implicit_resolvers.items()}
    # Register ints before floats because every int also matches the float pattern.
    for name, (pattern, first) in _YAML_SCALARS.items():
        HookFileLoader.add_implicit_resolver(_YAML_TAG + name, re.compile(f"^(?:{pattern})$"), list(first))
    HookFileLoader.add_constructor(_YAML_TAG + "int", _construct_int)
    return HookFileLoader


_HOOK_FILE_LOADER = _hook_file_loader()

# Well above any realistic hook file (those in docs/examples have a few KB).
MAX_HOOK_FILE_CHARS = 4 * 1024 * 1024
# The parsers only raise RecursionError where the thread's stack is small, so the depth is checked on its own.
MAX_HOOK_FILE_DEPTH = 100


@cache
def _hook_config_schema() -> dict[str, Any]:
    return json.loads((files("frooky") / "frooky-config.schema.json").read_text(encoding="utf-8"))


@cache
def _hook_config_validator() -> Draft7Validator:
    return Draft7Validator(_hook_config_schema())


def _leaf_errors(error) -> list:
    if not error.context:
        return [error]
    branches: dict[Any, list] = {}
    for sub in error.context:
        branches.setdefault(sub.schema_path[0], []).append(sub)

    def is_other_type(sub) -> bool:
        return sub.validator == "type" and not sub.path

    # A branch for another type or without its required keys is another form, e.g. a native collection for `javaClass`. So is a union
    # of such branches, e.g. a native hook with `symbol` or with `offset`.
    def is_other_form(sub) -> bool:
        return not sub.path and (sub.validator in ("type", "required") or (bool(sub.context) and all(map(is_other_type, sub.context))))

    # If one list fits better than another one, e.g. `[type, name, settings]` than `[type, settings]`.
    def is_other_list(sub) -> bool:
        return (sub.validator in ("minItems", "maxItems") and not sub.path) or (sub.validator == "type" and len(sub.path) == 1 and isinstance(error.instance, list))

    meant = list(branches.values())
    for is_other in (is_other_form, is_other_list):
        meant = [subs for subs in meant if not any(map(is_other, subs))] or meant
    return [leaf for subs in meant for sub in subs for leaf in _leaf_errors(sub)]


def _message(error, errors: list) -> str:
    """The message of a schema error. A value that is in none of several lists gets one with all of them, e.g. a decoder in `types`, where those of every kind of hook are possible."""
    if error.validator != "enum":
        return error.message
    names = dict.fromkeys(name for other in errors if other.validator == "enum" and other.absolute_path == error.absolute_path for name in other.validator_value)
    return f"{error.instance!r} is not one of {list(names)}"


def _format_schema_path(path: list[Any]) -> str:
    if not path:
        return "/"
    parts: list[str] = []
    for item in path:
        parts.append(f"[{item}]" if isinstance(item, int) else (str(item) if not parts else f".{item}"))
    return "".join(parts)


def validate_hook_config(config: Any) -> dict[str, Any]:
    errors = list(_hook_config_validator().iter_errors(config))
    if not errors:
        return config
    # `anyOf` unions fail with noisy outer errors; surface the deepest leaf errors first.
    priority = {"additionalProperties": 0, "required": 1, "not": 1, "enum": 2, "const": 2, "minimum": 2, "minLength": 2, "pattern": 3}
    ranked = sorted(
        (leaf for err in errors for leaf in _leaf_errors(err)),
        key=lambda e: (-len(e.absolute_path), priority.get(e.validator, 5)),
    )
    reserved = {f"{_format_schema_path(list(err.absolute_path))}: {hint}": None for err in ranked if (hint := reserved_decoder_hint(err))}
    if reserved:
        raise ValueError("; ".join(reserved))
    schema = _hook_config_schema()
    hints = {f"{_format_schema_path(list(err.absolute_path))}: {hint}": None for err in ranked for hint in hints_of(schema, config, err)}
    if hints:
        raise ValueError("; ".join(list(hints)[:5]))
    max_depth = len(ranked[0].absolute_path)
    seen: set[tuple[str, str]] = set()
    lines: list[str] = []
    for err in ranked:
        if len(err.absolute_path) < max_depth - 1 and lines:
            break
        loc, message = _format_schema_path(list(err.absolute_path)), _message(err, ranked)
        if (loc, message) not in seen:
            seen.add((loc, message))
            lines.append(f"{loc}: {message}")
            if len(lines) >= 5:
                break
    raise ValueError("; ".join(lines))


class _NamedText(io.StringIO):
    """StringIO with a filename so PyYAML reports the file path in error messages."""

    def __init__(self, text: str, name: str):
        super().__init__(text)
        self.name = name


def parse_hook_config(hook_path: Path) -> Any:
    if Path(hook_path).suffix.lower() == ".json":
        raise ValueError(f"a hook file is written in YAML. JSON is valid YAML in most cases, so try to rename it to {Path(hook_path).stem}.yaml")
    with open(hook_path, encoding="utf-8") as f:
        text = f.read(MAX_HOOK_FILE_CHARS + 1)
    if len(text) > MAX_HOOK_FILE_CHARS:
        raise ValueError(f"larger than {MAX_HOOK_FILE_CHARS // (1024 * 1024)} MiB")
    try:
        return yaml.load(_NamedText(text, str(hook_path)), Loader=_HOOK_FILE_LOADER)
    except yaml.YAMLError as err:
        raise ValueError(str(err)) from err


def _check_values(config: Any) -> Any:
    level = [config]
    for _ in range(MAX_HOOK_FILE_DEPTH):
        for value in level:
            # JSON can't hold it, so the agent wouldn't get the hook file.
            if isinstance(value, float) and not math.isfinite(value):
                raise ValueError(f"a number has to be finite, not {value}")
        level = [child for value in level if isinstance(value, (dict, list)) for child in (value.values() if isinstance(value, dict) else value)]
        if not level:
            return config
    raise RecursionError


def _name_of(param: Any) -> str | None:
    if isinstance(param, dict):
        return param.get("name")
    return param[1] if isinstance(param, list) and len(param) > 1 and isinstance(param[1], str) else None


def _check_slice(settings: dict[str, Any], names: list[str | None], location: str, kind: str, *, all_named: bool = True) -> None:
    """Whether each name in a `slice` is the one of exactly one of the parameters or the fields next to it."""
    for role, name in settings.get("slice", {}).items():
        if not isinstance(name, str):
            continue
        setting = f"{location}: 'slice.{role}: {name}'"
        if name == "$ret" and kind.startswith("parameter"):
            if settings.get("direction") != "out":
                raise ValueError(f"{setting} needs 'direction: out', as the return value only exists after the call")
        elif names.count(name) > 1:
            raise ValueError(f"{setting} names {names.count(name)} {kind}. Give each one its own name")
        elif name not in names and all_named:
            known = ", ".join(str(other) for other in names if other)
            raise ValueError(f"{setting} names none of the {kind}" + (f", only {known}" if known else ""))


def _check_slices(config: dict[str, Any]) -> dict[str, Any]:
    for type_name, definition in config.get("types", {}).items():
        fields = definition.get("fields", []) if isinstance(definition, dict) else []
        names = [_name_of(field) for field in fields]
        if repeated := next((name for name in names if names.count(name) > 1), None):
            raise ValueError(f"types.{type_name}: {names.count(repeated)} fields are called '{repeated}'. Give each one its own name")
        for k, field in enumerate(fields):
            _check_slice(settings_of(field), names, f"types.{type_name}.fields[{k}]", "fields of the struct")
    for i, collection in enumerate(config["hookCollections"]):
        for j, hook in enumerate(collection["hooks"]):
            params = hook.get("params", []) if isinstance(hook, dict) else []
            names = [_name_of(param) for param in params]
            # A parameter of Swift without a name has the one in the symbol of the method, which only the agent sees.
            all_named = "swiftType" not in collection or None not in names
            for k, param in enumerate(params):
                _check_slice(settings_of(param), names, f"hookCollections[{i}].hooks[{j}].params[{k}]", "parameters of the hook", all_named=all_named)
    return config


def load_hook_config(hook_path: Path) -> dict:
    try:
        return mark_large_integers(resolve_enums(_check_slices(validate_hook_config(_check_values(parse_hook_config(hook_path))))))
    except RecursionError:
        raise ValueError(f"Invalid hook file {Path(hook_path).name}: nested too deeply") from None
    except ValueError as err:
        raise ValueError(f"Invalid hook file {Path(hook_path).name}: {err}") from err


def load_hook_configs(hook_paths: list[Path]) -> list[dict]:
    return [load_hook_config(hook_path) for hook_path in hook_paths]


def load_user_scripts(
    session: frida.Session,
    agent: frida.Script,
    script_paths: list[Path],
    feed: Feed,
    platform: str,
    runtime: str | None = None,
) -> list[frida.Script]:
    """Load -l user scripts before agent init; scripts using an agent bridge run inside the agent.

    Standalone scripts cannot import the agent's bridges, and two Java bridges in one process recurse into each other's
    method replacements.
    """
    scripts = []
    warned_java_bridge = False
    for path in script_paths:
        source = compile_user_script(path)
        try:
            if uses_agent_bridge(source, platform):
                # The iOS agent hooks the IMP an ObjC method has after -l scripts run, so both hooks execute.
                if platform == "android" and not warned_java_bridge:
                    feed.log(
                        "warn",
                        "A -l script uses frida-java-bridge: if it hooks a Java method also declared in your hook files, the later hook replaces the earlier one.",
                    )
                    warned_java_bridge = True
                agent.exports_sync.load_user_script(path.name, source)
                continue
            script = session.create_script(source, runtime=runtime)
            script.on("message", create_user_script_message_handler(path.name, feed))
            script.set_log_handler(create_log_handler(feed, path.name))
            script.load()
        except Exception as err:
            raise RuntimeError(f"Failed to load {path.name}: {err}") from err
        scripts.append(script)
    return scripts
