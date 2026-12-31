"""The pages of the docs and of the skill for users have to fit the JSON schemas, the default values of the agent and the command line."""

from __future__ import annotations

import json
import math
import re
import textwrap
from collections.abc import Callable, Iterable, Iterator
from dataclasses import dataclass
from functools import cache
from pathlib import Path
from typing import Any

import pytest
import yaml

from frooky.cli import build_parser
from frooky.runner.config import _HOOK_FILE_LOADER, validate_hook_config
from frooky.runner.minimal import _KEPT_FIELDS
from frooky.runner.sdk_enums import resolve_enums

REPOSITORY = Path(__file__).resolve().parents[3]
PAGES = [path.relative_to(REPOSITORY).as_posix() for path in (REPOSITORY / "README.md", *sorted((REPOSITORY / "docs").rglob("*.md")), *sorted((REPOSITORY / "skills").rglob("*.md")))]
SETTINGS_PAGES = ["docs/hook-files.md", "skills/frooky/references/settings.md"]
CLI_PAGES = ["docs/cli.md", "skills/frooky/references/run.md"]

# YAML blocks that aren't part of a hook file, each with a key that only this block of the page has.
OTHER_YAML = {"docs/develop.md": "ios-simulator", "docs/under-the-hood/README.md": "hookSettings"}

# Text after the language, e.g. a title, is allowed.
FENCE = re.compile(r"^ *``` *([^\s`]*)[^\n`]*\n(.*?)^ *```$", re.MULTILINE | re.DOTALL)
LANGUAGES = {"bash", "c", "java", "javascript", "json", "kotlin", "mermaid", "objc", "swift", "text", "typescript", "yaml"}
CODE = re.compile(r"`([^`\n]+)`")


@dataclass
class Row:
    line: int
    cells: dict[str, str]

    @property
    def names(self) -> list[str]:
        """What the code in the first cell names. That of `{ min: 10, max: 34 }` is `min` and `max`."""
        names = []
        for code in codes(next(iter(self.cells.values()))):
            try:
                value = yaml.load(code, Loader=_HOOK_FILE_LOADER)
            except yaml.YAMLError:
                value = code
            names += list(value) if isinstance(value, dict) else [code]
        return names


@dataclass
class Table:
    line: int
    section: str
    headers: list[str]
    rows: list[Row]


@dataclass
class Page:
    name: str
    text: str

    @staticmethod
    def read(name: str) -> Page:
        return Page(name, (REPOSITORY / name).read_text(encoding="utf-8"))

    def problem(self, line: int, message: str) -> str:
        return f"{self.name}:{line}: {message}"

    def blocks(self, language: str) -> Iterator[tuple[int, str]]:
        """The first line and the text of each code block."""
        for match in FENCE.finditer(self.text):
            if match[1] == language:
                yield self.text.count("\n", 0, match.start(2)) + 1, textwrap.dedent(match[2])

    def text_lines(self) -> list[str]:
        """The lines, with empty ones in place of the code blocks."""
        return FENCE.sub(lambda match: "\n" * match[0].count("\n"), self.text).split("\n")

    def tables(self, *headers: str, section: str | None = None) -> list[Table]:
        """The tables that start with these columns."""
        tables: list[Table] = []
        heading = ""
        table: Table | None = None
        for number, line in enumerate(self.text_lines(), 1):
            if line.startswith("#"):
                heading = line.lstrip("#").strip()
            if not line.lstrip().startswith("|"):
                table = None
                continue
            cells = [cell.strip().replace("\\|", "|") for cell in re.split(r"(?<!\\)\|", line.strip())[1:-1]]
            if table is None:
                table = Table(number, heading, cells, [])
                tables.append(table)
            elif set("".join(cells)) - set(":-"):
                table.rows.append(Row(number, dict(zip(table.headers, cells, strict=True))))
        found = [table for table in tables if table.headers[: len(headers)] == list(headers) and section in (None, table.section)]
        assert found, f"{self.name}: no table with the columns {headers} in the section {section}"
        return found


class Schema:
    def __init__(self, path: str):
        self.root = json.loads((REPOSITORY / path).read_text(encoding="utf-8"))

    def _forms(self, node: dict[str, Any]) -> list[dict[str, Any]]:
        if "$ref" in node:
            return self._forms(self.root["definitions"][node["$ref"].removeprefix("#/definitions/")])
        return [form for each in node["anyOf"] for form in self._forms(each)] if "anyOf" in node else [node]

    def at(self, *path: str) -> list[dict[str, Any]]:
        """All forms of the value at a path. `[]` is an element of a list, `*` any key, and `?key` keeps the forms that have this key."""
        forms = self._forms(self.root)
        for step in path:
            if step.startswith("?"):
                forms = [form for form in forms if step[1:] in form.get("properties", {})]
                continue
            nodes = []
            for form in forms:
                if step == "[]":
                    items = form.get("items", [])
                    nodes += items if isinstance(items, list) else [items]
                elif step == "*":
                    nodes += [form["additionalProperties"]] if form.get("additionalProperties") else []
                elif step in form.get("properties", {}):
                    nodes.append(form["properties"][step])
            forms = [form for node in nodes for form in self._forms(node)]
        return forms

    def keys(self, *path: str) -> set[str]:
        return {key for form in self.at(*path) for key in form.get("properties", {})}

    def values(self, *path: str) -> set[str]:
        return {value for form in self.at(*path) for value in form.get("enum", [form["const"]] if "const" in form else [])}


HOOK_FILE = Schema("frooky/frooky-config.schema.json")
OUTPUT = Schema("docs/schema/frooky-output-ndjson.schema.json")

COLLECTION = ("hookCollections", "[]")
HOOK = (*COLLECTION, "hooks", "[]")
PARAM = (*HOOK, "params", "[]", "settings")
RETURN = (*HOOK, "returns", "settings")
METADATA = ("metadata",)
RECORD_KEYS = {"id", "timestamp", "type"}


def codes(text: str) -> list[str]:
    return CODE.findall(text)


def words(text: str) -> set[str]:
    """The code that can be the name of a field or a value, so no `-w`, `$init` or `metadata.id`."""
    return {code for code in codes(text) if re.fullmatch(r"[A-Za-z][\w-]+", code)}


def language_problems(page: Page) -> list[str]:
    """The other checks look for blocks by their language, so they would skip a `yml` or `sh` block."""
    return [page.problem(page.text.count("\n", 0, match.start(1)) + 1, f"a code block has the language '{match[1]}', these are known: {', '.join(sorted(LANGUAGES))}") for match in FENCE.finditer(page.text) if match[1] not in LANGUAGES]


def column_problems(page: Page, table: Table, expected: list[str]) -> list[str]:
    """A column with another header would be left out of the checks."""
    return [] if table.headers == expected else [page.problem(table.line, f"the columns are {' | '.join(table.headers)}, not {' | '.join(expected)}")]


def compare(page: Page, tables: list[Table], expected: Iterable[str], what: str) -> list[str]:
    """The names in the first column of the tables have to be exactly the expected ones."""
    expected = set(expected)
    named = [(row.line, name) for table in tables for row in table.rows for name in row.names]
    unknown = [page.problem(line, f"`{name}` isn't {what}, these are: {', '.join(sorted(expected))}") for line, name in named if name not in expected]
    return unknown + [page.problem(tables[0].line, f"the table lacks `{name}`, {what}") for name in sorted(expected - {name for _, name in named})]


# ---------------------------------------------------------------- YAML blocks

# A kind of hook is known by the key of its collection. The names are for blocks that leave them out.
HOOK_KINDS = {
    "javaClass": ("com.example.App", {"method": "run"}),
    "module": ("libapp.so", {"symbol": "run"}),
    "objcClass": ("App", {"method": "-run"}),
    "swiftType": ("App", {"method": "run"}),
}


def hook_files(block: Any) -> list[dict[str, Any]]:
    """The hook files that a block can be a part of: one, or one for each kind of hook. None at all if it is something else."""
    if isinstance(block, list):
        is_collections = any(isinstance(item, dict) and "hooks" in item for item in block)
        return [{"hookCollections": block}] if is_collections else hook_files({"params": block})
    if not isinstance(block, dict):
        return []
    if "hookCollections" in block or block.keys() <= HOOK_FILE.keys():
        return [{"hookCollections": [], **block}]
    if block.keys() & HOOK_KINDS.keys():
        return [{"hookCollections": [block]}]
    if "hooks" in block:
        return [{"hookCollections": [{key: name, **block}]} for key, (name, _) in HOOK_KINDS.items()]
    if block.keys() & {"method", "symbol", "offset", "params", "returns"}:
        return [{"hookCollections": [{key: name, "hooks": [block if "offset" in block else {**hook, **block}]}]} for key, (name, hook) in HOOK_KINDS.items()]
    return []


def validation_error(hook_file: dict[str, Any]) -> str | None:
    try:
        resolve_enums(validate_hook_config(hook_file))
    except ValueError as err:
        return str(err)
    return None


def fill_template(text: str) -> str:
    """A syntax template with values in place of `<settings>`, `<method name>` and `, ...`, so that its keys are checked too."""
    text = re.sub(r", \.\.\.(?= *[}\]])", "", text.replace("<settings>", "maxLength: 1"))
    return re.sub(r"(?<!\w)<[a-z][\w ]*>", "run", text)


def yaml_problems(page: Page) -> list[str]:
    problems = []
    for line, text in page.blocks("yaml"):
        try:
            # The empty lines make the line of an error the one in the page.
            block = yaml.load("\n" * (line - 1) + fill_template(text), Loader=_HOOK_FILE_LOADER)
        except yaml.MarkedYAMLError as err:
            problems.append(page.problem(err.problem_mark.line + 1 if err.problem_mark else line, f"invalid YAML: {err.problem}"))
            continue
        # A block with only comments is None.
        if block is None or (isinstance(block, dict) and OTHER_YAML.get(page.name) in block):
            continue
        errors = [validation_error(hook_file) for hook_file in hook_files(block)]
        if not errors:
            problems.append(page.problem(line, "this YAML block isn't a part of a hook file. Correct it, or add it to OTHER_YAML in test_docs.py"))
        elif all(errors):
            problems.append(page.problem(line, " or ".join(dict.fromkeys(filter(None, errors)))))
    return problems


# ------------------------------------------------------------------- Settings

SETTING_COLUMNS = {
    "File, collection, hook": [("settings",), (*COLLECTION, "settings"), (*HOOK, "settings")],
    # Those of a list are for C types, and `fields` and `size` declare a struct.
    "`types`": [("types", "*"), ("types", "*", "[]")],
    "Parameter": [PARAM],
    "Return value": [RETURN],
}
SETTINGS = {column: {key for path in paths for key in HOOK_FILE.keys(*path)} - {"fields", "size"} for column, paths in SETTING_COLUMNS.items()}


@cache
def agent_defaults() -> dict[str, str]:
    text = (REPOSITORY / "frooky/agent/src/shared/defaultValues.ts").read_text(encoding="utf-8")
    values = dict(re.findall(r"^  (\w+): ([^,{]+),$", text, re.MULTILINE))
    values["direction"] = re.findall(r"^export const DEFAULT_DECODE_AT\b.* = (.+);$", text, re.MULTILINE)[0]
    return {name: str(math.prod(map(int, value.split("*")))) if re.fullmatch(r"[\d *]+", value) else value for name, value in values.items()}


def default_values(setting: str) -> set[str]:
    """The default in the agent and those in the descriptions of the schema, as the docs write them."""
    forms = [form for paths in SETTING_COLUMNS.values() for path in paths for form in HOOK_FILE.at(*path) if setting in form.get("properties", {})]
    described = [default for form in forms for default in re.findall(r"Default: `([^`]+)`", form["properties"][setting].get("description", ""))]
    values = {value.strip('"') for value in [*described, *filter(None, [agent_defaults().get(setting)])]}
    return {"-" if value in ("null", "undefined") else value for value in values} or {"-"}


def settings_problems(page: Page) -> list[str]:
    tables = page.tables("Setting", "Default")
    # The skill leaves out where `types` can have a setting.
    columns = [column for column in SETTING_COLUMNS if page.name == "docs/hook-files.md" or column != "`types`"]
    problems = column_problems(page, tables[0], ["Setting", "Default", "What it does", *columns])
    problems += compare(page, tables, set().union(*SETTINGS.values()), "a setting of the schema")
    for row in tables[0].rows:
        for name in row.names:
            default = row.cells["Default"].strip('`"')
            if {default} != default_values(name):
                problems.append(page.problem(row.line, f"the default of `{name}` is {' or '.join(sorted(default_values(name)))}, not {default}"))
            minimum = re.search(r"at least `(\d+)`", row.cells["What it does"])
            minimums = {form.get("minimum") for paths in SETTING_COLUMNS.values() for path in paths for form in HOOK_FILE.at(*path, name)}
            if minimum and {int(minimum[1])} != minimums:
                problems.append(page.problem(row.line, f"the minimum of `{name}` in the schema is {minimums}, not {minimum[1]}"))
            for column in SETTING_COLUMNS.keys() & row.cells.keys():
                problems += allowed_problems(page, row, column, name, name in SETTINGS[column])
    return problems


def allowed_problems(page: Page, row: Row, column: str, name: str, allowed: bool) -> list[str]:
    if row.cells[column].startswith("❌") != allowed:
        return []
    return [page.problem(row.line, f"the schema {'allows' if allowed else 'rejects'} `{name}` in the column '{column}'")]


# -------------------------------------------------- Decoders and other lists


def decoders(kind: str, *option: str) -> set[str]:
    """The decoders of a kind of hook, or the names that an option of one can have."""
    values = (*COLLECTION, f"?{kind}", "hooks", "[]", "params", "[]", "settings", "decoder", *option)
    return HOOK_FILE.values(*values) | (set() if option else HOOK_FILE.keys(*values))


DECODERS = {kind: decoders(kind) for kind in HOOK_KINDS}


def decoder_problems(page: Page) -> list[str]:
    tables = page.tables("Decoder", "Java")
    columns = {"Java": "javaClass", "Native": "module", "ObjC" if page.name == "docs/decoders/named-decoders.md" else "Objective-C": "objcClass", "Swift (preview)": "swiftType"}
    problems = column_problems(page, tables[0], ["Decoder", *columns, "Shows"])
    problems += compare(page, tables, set().union(*DECODERS.values()), "a decoder of the schema")
    for row in tables[0].rows:
        for column in columns.keys() & row.cells.keys():
            for name in row.names:
                problems += allowed_problems(page, row, column, name, name in DECODERS[columns[column]])
    return problems


def system_constant_problems(page: Page) -> list[str]:
    presets = {(decoder, name) for decoder in ("bitmask", "constant") for name in decoders("module", decoder)}
    table = page.tables("`decoder`", "For", section="Constants of System Calls")[0]
    named = {tuple(code.strip("{} ").split(": ")): row.line for row in table.rows for code in codes(row.cells["`decoder`"])}
    problems = [page.problem(line, f"`{': '.join(preset)}` isn't in the schema") for preset, line in named.items() if preset not in presets]
    return problems + [page.problem(table.line, f"the table lacks `{decoder}: {name}`") for decoder, name in sorted(presets - named.keys())]


def filter_problems(page: Page) -> list[str]:
    conditions = {"`argFilter`, `returnFilter`": HOOK_FILE.keys(*PARAM, "argFilter"), "`callerFilter`": HOOK_FILE.keys(*HOOK, "settings", "callerFilter")}
    assert conditions["`argFilter`, `returnFilter`"] == HOOK_FILE.keys(*RETURN, "returnFilter")
    tables = page.tables("Condition", "Matches", *conditions)
    problems = compare(page, tables, set().union(*conditions.values()), "a condition of the schema")
    for row in tables[0].rows:
        for column, names in conditions.items():
            for name in row.names:
                problems += allowed_problems(page, row, column, name, name in names)
    return problems


def metadata_problems(page: Page) -> list[str]:
    tables = page.tables("Field", "Value")
    problems = compare(page, tables, HOOK_FILE.keys(*METADATA), "a field of `metadata`")
    for row in tables[0].rows:
        for name in row.names:
            if values := HOOK_FILE.values(*METADATA, name):
                problems += value_problems(page, row, name, values, row.cells["Value"])
    return problems


def value_problems(page: Page, row: Row, name: str, values: set[str], cell: str) -> list[str]:
    named = set(codes(cell))
    return [] if named == values else [page.problem(row.line, f"the values of `{name}` are {', '.join(sorted(values))}, not {', '.join(sorted(named))}")]


def hook_file_problems(page: Page) -> list[str]:
    problems = compare(page, page.tables("Key", "Description", section="File Structure"), HOOK_FILE.keys(), "a key of a hook file")
    kinds = page.tables("Key", "Hooks", "Platform", "Collection options")
    problems += compare(page, kinds, HOOK_KINDS, "a kind of hook collection")
    for row in kinds[0].rows:
        for name in row.names:
            options = HOOK_FILE.keys(*COLLECTION, f"?{name}") - {name, "hooks", "settings"}
            problems += value_problems(page, row, name, options, row.cells["Collection options"])
    return problems


def value_list_problems(page: Page) -> list[str]:
    problems = compare(page, page.tables("`byteFormat`"), HOOK_FILE.values("settings", "byteFormat"), "a value of `byteFormat`")
    problems += compare(page, page.tables("`direction`"), HOOK_FILE.values(*PARAM, "direction"), "a value of `direction`")
    return problems + compare(page, page.tables("Key", "Meaning"), HOOK_FILE.keys(*PARAM, "slice"), "a key of `slice`")


# --------------------------------------------------------------- Command line

OPTIONS = {name: action for action in build_parser()._actions for name in action.option_strings}


def used_options(command: str) -> list[tuple[str, str]]:
    """The options of a command, each with the word after it, or an empty one. `-vv` is `-v`."""
    options = re.findall(r"(?<!\S)(--?[A-Za-z][\w-]*)(?:[ =](<[^>]*>|[^\s-]\S*))?", command)
    return [(re.sub(r"^-(\w)\1+$", r"-\1", option), value) for option, value in options]


def usage_problems(page: Page, line: int, option: str, value: str) -> list[str]:
    if option not in OPTIONS:
        return [page.problem(line, f"frooky has no option `{option}`")]
    choices = set(OPTIONS[option].choices or [])
    shown = set(value.strip("<>").split("|"))
    # A placeholder has to name all choices, e.g. `<qjs|v8>`, and an example one of them.
    if choices and value and (shown != choices if value.startswith("<") else not shown <= choices):
        return [page.problem(line, f"`{option}` takes {', '.join(sorted(choices))}, not {value}")]
    return []


def command_problems(page: Page) -> list[str]:
    commands = [(line + number, text) for line, block in page.blocks("bash") for number, text in enumerate(block.split("\n"))]
    commands += [(number, code) for number, line in enumerate(page.text_lines(), 1) for code in codes(line)]
    problems = []
    for line, command in commands:
        # Up to a comment, or to the next command. The `>` and `|` of a placeholder don't end it.
        for arguments in re.findall(r"(?:^|\s)frooky ((?:<[^<>]*>|[^|#&;>])+)", command):
            problems += [problem for option, value in used_options(arguments) for problem in usage_problems(page, line, option, value)]
    return problems


def option_problems(page: Page) -> list[str]:
    problems = []
    for table in page.tables("Option"):
        for row in table.rows:
            used = [each for code in codes(row.cells["Option"]) for each in used_options(code)]
            problems += [problem for option, value in used for problem in usage_problems(page, row.line, option, value)]
            known = [(OPTIONS[option], option, value) for option, value in used if option in OPTIONS]
            # The value is only written after the last name of an option.
            with_value = [action for action, _, value in known if value]
            for action, option, value in known:
                if action.nargs == 0 and value:
                    problems.append(page.problem(row.line, f"`{option}` takes no value"))
                if action.nargs != 0 and action not in with_value:
                    problems.append(page.problem(row.line, f"`{option}` is shown without its value"))
    return problems


def missing_option_problems(page: Page) -> list[str]:
    tables = page.tables("Option", section="Options")
    named = {option for table in tables for row in table.rows for code in codes(row.cells["Option"]) for option, _ in used_options(code)}
    return [page.problem(tables[0].line, f"the tables lack the option `{option}`") for option in OPTIONS if option not in named]


# ------------------------------------------------------------- Output records

EVENT_SECTIONS = {"Java Events": "?javaClass", "Native Events": "?module", "Objective-C Events (iOS)": "?objcClass", "Swift Events (iOS, Preview)": "?swiftType"}
RECORDS = {"call": ("?argsIn",), "session-start": ("?frooky",), "hook-file": ("?sha256",), "hook": ("?state", "?waitsFor"), "session-end": ("?reason", "?duration")}
# Words of a description that explain a value and aren't one: a `class` method of Swift is `static`.
EXPLANATIONS = {("Swift Events (iOS, Preview)", "methodType"): {"class"}}


def field_problems(page: Page, table: Table, record: tuple[str, ...]) -> list[str]:
    """The values and the fields that the description of a field names have to be those of the schema."""
    problems = []
    siblings = OUTPUT.keys(*record)
    for row in table.rows:
        for name in row.names:
            named = words(row.cells["Description"])
            values = OUTPUT.values(*record, name)
            if values and "See below" not in row.cells["Description"]:
                problems += [page.problem(row.line, f"the description of `{name}` lacks the value `{value}`") for value in sorted(values - named)]
                unknown = named - values - siblings - EXPLANATIONS.get((table.section, name), set())
                problems += [page.problem(row.line, f"`{name}` has no value `{word}`") for word in sorted(unknown)]
            # `metadata` has a page of its own, and the text below the table describes a `DecodedValue`.
            fields = OUTPUT.keys(*record, name) if name not in ("metadata", "returnValue") else set()
            if fields:
                nested = [OUTPUT.values(*record, name, field) for field in fields]
                known = fields.union(siblings, *nested)
                # A description that names none of the values links to them, e.g. those of `skipped`.
                problems += [page.problem(row.line, f"the description of `{name}` lacks the value `{value}`") for values in nested if values & named for value in sorted(values - named)]
                problems += [page.problem(row.line, f"the description of `{name}` lacks its field `{field}`") for field in sorted(fields - named)]
                problems += [page.problem(row.line, f"`{name}` has no field `{word}`") for word in sorted(named - known)]
    return problems


def content_problems(page: Page, row: Row, record: tuple[str, ...], fields: list[str]) -> list[str]:
    """What a short description of these fields names has to exist. If it names one value of a field, it has to name all of them."""
    named = words(row.cells["Content"])
    values = {field: OUTPUT.values(*record, field) for field in fields}
    # The keys of a hook that decide which fields its events have.
    known = OUTPUT.keys(*record).union(*values.values(), HOOK_FILE.keys(*HOOK), HOOK_FILE.values(*PARAM, "direction"))
    known = known.union(*(OUTPUT.keys(*record, field) | OUTPUT.keys(*record, field, "[]") for field in fields))
    problems = [page.problem(row.line, f"`{word}` is no field or value of {', '.join(row.names)}") for word in sorted(named - known)]
    return problems + [page.problem(row.line, f"the description lacks the value `{value}` of `{field}`") for field, all_values in values.items() if named & all_values for value in sorted(all_values - named)]


def record_type_problems(page: Page, table: Table) -> list[str]:
    return [problem for row in table.rows for name in row.names if name in RECORDS for problem in content_problems(page, row, RECORDS[name], sorted(OUTPUT.keys(*RECORDS[name])))]


def event_problems(page: Page) -> list[str]:
    common = page.tables("Field", "Type", section="Common Event Fields")[0]
    common_names = {name for row in common.rows for name in row.names}
    call = ("?argsIn",)
    kinds = {section: OUTPUT.keys(*call, key) for section, key in EVENT_SECTIONS.items()}
    problems = compare(page, [common], (set.union(*kinds.values()) & common_names) | set.intersection(*kinds.values()), "a field of all events")
    problems += field_problems(page, common, call)
    for section, key in EVENT_SECTIONS.items():
        table = page.tables("Field", section=section)[0]
        problems += compare(page, [table], kinds[section] - common_names, f"a field of {section}")
        problems += field_problems(page, table, (*call, key))
    return problems


def record_problems(page: Page) -> list[str]:
    records = page.tables("`type`", "When")
    problems = compare(page, records, OUTPUT.values("type"), "the type of a record") + record_type_problems(page, records[0])
    hook_fields = [OUTPUT.keys("?state", "?hookFile", key) for key in EVENT_SECTIONS.values()]
    # The fields that name a hook are those of its events.
    for name, fields in [("session-start", None), ("hook-file", None), ("hook", set.intersection(*hook_fields)), ("session-end", None)]:
        table = page.tables("Field", section=f"`{name}`")[0]
        problems += compare(page, [table], (fields or OUTPUT.keys(*RECORDS[name])) - RECORD_KEYS, f"a field of a `{name}` record")
        problems += field_problems(page, table, RECORDS[name])
    problems += compare(page, page.tables("`state`", "Meaning"), OUTPUT.values("?waitsFor", "state"), "a state of a hook")
    counts = OUTPUT.keys("hooks", "[]") - set.union(*hook_fields)
    hooks = next(row for row in page.tables("Field", section="`session-end`")[0].rows if row.names == ["hooks"])
    named = words(hooks.cells["Description"])
    problems += [page.problem(hooks.line, f"the description of `hooks` lacks its field `{count}`") for count in sorted(counts - named)]
    problems += [page.problem(hooks.line, f"`hooks` has no field `{word}`") for word in sorted(named - OUTPUT.keys("hooks", "[]") - RECORDS.keys())]
    return problems + compare(page, page.tables("Field", section="Minimal Output"), _KEPT_FIELDS, "a field of the minimal output")


def skill_output_problems(page: Page) -> list[str]:
    fields = OUTPUT.keys("?argsIn")
    problems = []
    for row in page.tables("Field", "Content")[0].rows:
        problems += [page.problem(row.line, f"an event has no field `{name}`") for name in row.names if name not in fields]
        problems += content_problems(page, row, RECORDS["call"], row.names)
    records = page.tables("`type`", "Content")
    return problems + record_type_problems(page, records[0]) + compare(page, records, OUTPUT.values("type") - {"call"}, "the type of another record")


# ---------------------------------------------------------------------- Tests

CHECKS: list[tuple[Callable[[Page], list[str]], list[str]]] = [
    (language_problems, PAGES),
    (yaml_problems, PAGES),
    (command_problems, PAGES),
    (settings_problems, SETTINGS_PAGES),
    (metadata_problems, SETTINGS_PAGES),
    (hook_file_problems, ["docs/hook-files.md"]),
    (decoder_problems, ["docs/decoders/named-decoders.md", "skills/frooky/references/settings.md"]),
    (value_list_problems, ["docs/decoders/settings.md"]),
    (system_constant_problems, ["docs/decoders/named-decoders.md"]),
    (filter_problems, ["docs/event-filters.md", "skills/frooky/references/settings.md"]),
    (option_problems, CLI_PAGES),
    (missing_option_problems, ["docs/cli.md"]),
    (event_problems, ["docs/output.md"]),
    (record_problems, ["docs/output.md"]),
    (skill_output_problems, ["skills/frooky/references/run.md"]),
]


@pytest.mark.parametrize(("check", "name"), [(check, name) for check, names in CHECKS for name in names])
def test_page_fits_the_schema_and_the_code(check: Callable[[Page], list[str]], name: str):
    problems = check(Page.read(name))
    assert not problems, "\n" + "\n".join(problems)


def test_the_exceptions_are_still_needed():
    for name, key in OTHER_YAML.items():
        assert any(re.search(rf"^{key}:", text, re.MULTILINE) for _, text in Page.read(name).blocks("yaml")), f"{name} has no YAML block with `{key}` any more"


def test_reads_the_default_values_of_the_agent():
    assert agent_defaults().keys() >= HOOK_FILE.keys("settings") | {"direction"}


def test_finds_a_default_that_changed_in_the_agent(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setitem(agent_defaults(), "maxDepth", "11")
    for name in SETTINGS_PAGES:
        assert any("the default of `maxDepth` is 10 or 11, not 10" in problem for problem in settings_problems(Page.read(name)))


HOOK_FILES, SKILL_SETTINGS = SETTINGS_PAGES
CLI, SKILL_RUN = CLI_PAGES
OUTPUT_PAGE, DECODERS_PAGE = "docs/output.md", "docs/decoders/README.md"
NAMED_DECODERS, DECODER_SETTINGS = "docs/decoders/named-decoders.md", "docs/decoders/settings.md"
FILTERS = "docs/event-filters.md"
HOOK_DECLARATION = "docs/hook-declaration.md"


# Each changes the first line of a page that matches.
@pytest.mark.parametrize(
    ("check", "name", "line", "old", "new", "problem"),
    [
        (yaml_problems, HOOK_DECLARATION, "unsigned char \\*, out, ", "decoder: hex", "decoder: hexx", "'hexx' is not one of"),
        (yaml_problems, HOOK_FILES, "^  id: crypto-ecb-mode", "  id:", "  idd:", "'idd' is no field of 'metadata'"),
        (yaml_problems, HOOK_DECLARATION, "^    returns: { decoder: base64 }", "returns", "return", "'return' is unknown, did you mean 'returns'?"),
        (yaml_problems, HOOK_DECLARATION, "^  - symbol: PKCS5", "PKCS5", "*PKCS5", "invalid YAML"),
        (yaml_problems, DECODERS_PAGE, "session, { decoder: { fields: \\[token, user", "decoder", "decode", "'decode' is unknown, did you mean 'decoder'?"),
        (yaml_problems, FILTERS, "^  - \\[int, port", "max:", "maximum:", "'maximum' was unexpected"),
        (yaml_problems, HOOK_DECLARATION, "^    returns: { <settings> }", "returns", "return", "'return' is unknown, did you mean 'returns'?"),
        (yaml_problems, "docs/develop.md", "^ios-simulator:", "ios-simulator", "simulator", "isn't a part of a hook file"),
        (yaml_problems, "skills/frooky/references/native.md", r"direction: out, slice: { length: \$ret", "out", "output", "'output' is not one of"),
        (command_problems, "README.md", "^frooky .*-U", "-U", "--usbb", "no option `--usbb`"),
        (command_problems, "docs/ios.md", "frooky -H <host:port> -n", "-n", "--bogus", "no option `--bogus`"),
        (language_problems, HOOK_FILES, "^```yaml", "yaml", "yml", "a code block has the language 'yml'"),
        (language_problems, CLI, "^```bash", "bash", "sh", "a code block has the language 'sh'"),
        (settings_problems, HOOK_FILES, r"^\| \[`maxItems`", "`100`", "`10`", "the default of `maxItems` is 100, not 10"),
        (settings_problems, HOOK_FILES, r"^\| \[`maxItems`", "`1`", "`0`", "the minimum of `maxItems` in the schema is {1}, not 0"),
        (settings_problems, HOOK_FILES, r"^\| \[`errno`", "✅", "❌", "the schema allows `errno` in the column 'Return value'"),
        (settings_problems, HOOK_FILES, r"^\| \[`slice`", "✅ ⁴", "❌", "the schema allows `slice` in the column '`types`'"),
        (settings_problems, HOOK_FILES, r"^\| \[`slice`", "`slice`", "`slices`", "`slices` isn't a setting"),
        (settings_problems, SKILL_SETTINGS, r"^\| `direction`", "`in` ", "`out` ", "the default of `direction` is in, not out"),
        (settings_problems, SKILL_SETTINGS, r"^\| `decoder` ", "❌", "✅", "the schema rejects `decoder` in the column 'File, collection, hook'"),
        (settings_problems, HOOK_FILES, r"^\| Setting ", "File, collection, hook", "File, collection or hook", "the columns are"),
        (settings_problems, SKILL_SETTINGS, r"^\| Setting ", "Return value", "Returns", "the columns are"),
        (metadata_problems, HOOK_FILES, r"^\| `severity`", "`high`", "`hot`", "the values of `severity` are"),
        (metadata_problems, SKILL_SETTINGS, r"^\| `tags`", "`tags`", "`labels`", "`labels` isn't a field"),
        (hook_file_problems, HOOK_FILES, r"^\| `objcClass`", "`includeSubclasses`", "`classLoader`", "the values of `objcClass` are includeSubclasses, not classLoader"),
        (hook_file_problems, HOOK_FILES, r"^\| `types`", "`types`", "`type`", "`type` isn't a key"),
        (decoder_problems, NAMED_DECODERS, r"^\| \[`fd`\]", "`fd`", "`fdd`", "`fdd` isn't a decoder"),
        (decoder_problems, NAMED_DECODERS, r"^\| \[`fd`\]", "❌", "✅", "the schema rejects `fd` in the column 'Java'"),
        (decoder_problems, SKILL_SETTINGS, r"^\| `{ call:", "❌", "✅", "the schema rejects `call` in the column 'Native'"),
        (decoder_problems, NAMED_DECODERS, r"^\| Decoder .*Java", "ObjC", "Obj-C", "the columns are"),
        (value_list_problems, DECODER_SETTINGS, r"^\| `inout`", "`inout`", "`both`", "`both` isn't a value of `direction`"),
        (system_constant_problems, NAMED_DECODERS, r"^\| `{ bitmask: mmapProt", "mmapProt", "mmapProtection", "`bitmask: mmapProtection` isn't in the schema"),
        (filter_problems, FILTERS, r"^\| `{ min: 10", "❌", "✅", "the schema rejects `min` in the column '`callerFilter`'"),
        (filter_problems, SKILL_SETTINGS, r"^\| `{ contains:", "contains", "includes", "`includes` isn't a condition"),
        (option_problems, CLI, r"^\| `-w`", "--watch", "--wach", "no option `--wach`"),
        (option_problems, CLI, r"^\| `-w`", "--watch", "--watch <file>", "`--watch` takes no value"),
        (option_problems, CLI, r"^\| `--runtime", "v8", "v9", "`--runtime` takes qjs, v8, not <qjs|v9>"),
        (option_problems, CLI, r"^\| `--format", "<ndjson\\|json>", "<format>", "`--format` takes json, ndjson, not <format>"),
        (option_problems, CLI, r"^\| `-o`", "--output <path>", "--output", "`--output` is shown without its value"),
        (option_problems, SKILL_RUN, r"^\| `-N <", "-n <name>", "-n", "`-n` is shown without its value"),
        (option_problems, SKILL_RUN, r"^\| `--format", "json", "xml", "`--format` takes json, ndjson, not xml"),
        (option_problems, SKILL_RUN, r"^\| `-m`", "-m", "-x", "no option `-x`"),
        (event_problems, OUTPUT_PAGE, r"^\| `swiftKind`", "`enum`", "`actor`", "the description of `swiftKind` lacks the value `enum`"),
        (event_problems, OUTPUT_PAGE, r"^\| `swiftKind`", "or `protocol`", "`protocol` or `actor`", "`swiftKind` has no value `actor`"),
        (event_problems, OUTPUT_PAGE, r"^\| `methodType` .*`static`", "or `static`", "`class` or `static`", "`methodType` has no value `class`"),
        (event_problems, OUTPUT_PAGE, r"^\| `stackTrace` ", "`skipped`", "`reason`", "`stackTrace` has no field `reason`"),
        (event_problems, OUTPUT_PAGE, r"^\| `argsOut` ", "`argsOut`", "`argsBack`", "`argsBack` isn't a field of all events"),
        (event_problems, OUTPUT_PAGE, r"^\| `address` ", "`address`", "`pointer`", "`pointer` isn't a field of Native Events"),
        (record_problems, OUTPUT_PAGE, r"^\| `target` ", "`build`", "`number`", "`target` has no field `number`"),
        (record_problems, OUTPUT_PAGE, r"^\| `device` ", " or `iOS`", "", "the description of `device` lacks the value `iOS`"),
        (record_problems, OUTPUT_PAGE, r"^\| `sha256` ", "`sha256`", "`checksum`", "`checksum` isn't a field"),
        (record_problems, OUTPUT_PAGE, r"^\| `notFound` ", "`notFound`", "`missing`", "`missing` isn't a state"),
        (record_problems, OUTPUT_PAGE, r"^\| `hooks` ", "`filtered`", "`dropped`", "lacks its field `filtered`"),
        (record_problems, OUTPUT_PAGE, r"^\| `hooks` ", "`filtered`", "`filtered`, `lost`", "`hooks` has no field `lost`"),
        (record_problems, OUTPUT_PAGE, r"^\| `runtime` ", "`v8`", "`v8`, `jsc`", "`runtime` has no value `jsc`"),
        (record_problems, OUTPUT_PAGE, r"^\| `state` .*`loaded`", "`reloaded`", "`failed`, `reloaded`", "`state` has no value `failed`"),
        (record_problems, OUTPUT_PAGE, r"^\| \[`hook`\]", "`hooked`", "`installed`", "`installed` is no field or value of hook"),
        (record_problems, OUTPUT_PAGE, r"^\| \[`hook`\]", "`waiting`, ", "", "the description lacks the value `waiting` of `state`"),
        (record_problems, OUTPUT_PAGE, r"^\| `objectId`.*\| None", "`objectId`", "`timestamp`", "`timestamp` isn't a field of the minimal output"),
        (skill_output_problems, SKILL_RUN, r"^\| `hookFiles` ", "`hookFiles`", "`files`", "an event has no field `files`"),
        (skill_output_problems, SKILL_RUN, r"^\| `type`, `kind`", "`objc`", "`objectivec`", "`objectivec` is no field or value of type, kind"),
        (skill_output_problems, SKILL_RUN, r"^\| `hook` ", "`hooked`", "`installed`", "`installed` is no field or value of hook"),
    ],
)
def test_finds_a_mistake(check: Callable[[Page], list[str]], name: str, line: str, old: str, new: str, problem: str):
    lines = Page.read(name).text.split("\n")
    number = next(number for number, text in enumerate(lines) if re.search(line, text) and old in text)
    lines[number] = lines[number].replace(old, new, 1)

    problems = check(Page(name, "\n".join(lines)))

    found = [each for each in problems if problem in each]
    assert found, problems
    # The error of a YAML block has the line where the block starts, unless it isn't YAML at all.
    start = max(index for index, text in enumerate(lines[:number]) if "```yaml" in text) + 2 if check is yaml_problems and "invalid YAML" not in problem else number + 1
    assert found[0].startswith(f"{name}:{start}: ")


@pytest.mark.parametrize(
    ("check", "name", "line", "problem"),
    [
        (settings_problems, HOOK_FILES, r"^\| \[`maxDepth`", "the table lacks `maxDepth`"),
        (settings_problems, SKILL_SETTINGS, r"^\| `set` ", "the table lacks `set`"),
        (metadata_problems, HOOK_FILES, r"^\| `custom`", "the table lacks `custom`"),
        (hook_file_problems, HOOK_FILES, r"^\| `swiftType`", "the table lacks `swiftType`"),
        (decoder_problems, NAMED_DECODERS, r"^\| \[`sha256`\]", "the table lacks `sha256`"),
        (decoder_problems, SKILL_SETTINGS, r"^\| `fd`, `utf16`", "the table lacks `utf16`"),
        (value_list_problems, DECODER_SETTINGS, r"^\| `hex` ", "the table lacks `hex`"),
        (system_constant_problems, NAMED_DECODERS, r"^\| `{ constant: socketDomain", "the table lacks `constant: socketDomain`"),
        (filter_problems, FILTERS, r"^\| `{ not:", "the table lacks `not`"),
        (missing_option_problems, CLI, r"^\| `--frida-types`", "the tables lack the option `--frida-types`"),
        (event_problems, OUTPUT_PAGE, r"^\| `exception` ", "the table lacks `exception`"),
        (event_problems, OUTPUT_PAGE, r"^\| `javaClass` ", "the table lacks `javaClass`"),
        (record_problems, OUTPUT_PAGE, r"^\| `duration` ", "the table lacks `duration`"),
        (record_problems, OUTPUT_PAGE, r"^\| `waitsFor` ", "the table lacks `waitsFor`"),
        (skill_output_problems, SKILL_RUN, r"^\| `hook-file` ", "the table lacks `hook-file`"),
    ],
)
def test_finds_a_missing_row(check: Callable[[Page], list[str]], name: str, line: str, problem: str):
    lines = Page.read(name).text.split("\n")
    del lines[next(number for number, text in enumerate(lines) if re.search(line, text))]

    problems = check(Page(name, "\n".join(lines)))

    found = [each for each in problems if problem in each]
    assert found, problems
    table = int(found[0].split(":")[1])
    assert lines[table - 1].startswith("| ")
    assert re.fullmatch(r"[| :-]+", lines[table])


def test_reads_a_block_with_text_after_its_language():
    page = Page("page.md", '```yaml title="hooks.yaml"\nhookz: []\n```\n')

    assert yaml_problems(page) == ["page.md:2: this YAML block isn't a part of a hook file. Correct it, or add it to OTHER_YAML in test_docs.py"]


def test_the_known_structs_are_complete():
    page = (REPOSITORY / "docs/decoders/native.md").read_text(encoding="utf-8")
    listed = set(re.findall(r"`([^`]+)`", page.split("### Known Structs\n")[1].split("[`structs.yaml`]")[0]))
    registry = (REPOSITORY / "frooky/agent/src/ios/native/decoders/framework/iosNativeRegistry.ts").read_text(encoding="utf-8")
    known = set(yaml.safe_load((REPOSITORY / "scripts/native_functions/structs.yaml").read_text(encoding="utf-8"))["structs"]) | set(re.findall(r'^    (\w+): "struct \w+",$', registry, re.MULTILINE))
    assert listed - {"types"} == known
