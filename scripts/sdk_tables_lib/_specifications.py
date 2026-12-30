"""The lists in scripts/native_functions/, and the hash of the part of them that a generated table is made from.

Only the standard library: format_and_lint.py imports it.
"""

from __future__ import annotations

import hashlib
import re
from pathlib import Path

FUNCTIONS_DIR = Path(__file__).resolve().parents[1] / "native_functions"
SPECIFICATIONS = ("platform.yaml", "third_party.yaml")
SYSTEM_CONSTANTS = ("system_constants.yaml",)
STRUCTS = ("structs.yaml",)
ENUMS = "enums.yaml"
PLATFORMS = ("android", "ios")
HASH_LINE = "// Functions: sha256 {hash}"
CONSTANTS_HASH_LINE = "// Constants: sha256 {hash}"
STRUCTS_HASH_LINE = "// Structs: sha256 {hash}"
HASH = re.compile(r"^// (?:Functions|Constants|Structs): sha256 (\w+)$", re.MULTILINE)
PLATFORM_BLOCK = re.compile(rf"^( *)({'|'.join(PLATFORMS)}):")
MODULES = re.compile(r"^    modules: *\{(.*)\}")
ENTRY = re.compile(r"^  (\S[^:]*):")


def indentation(line: str) -> int:
    return len(line) - len(line.lstrip(" "))


def without_other_platforms(lines: list[str], platform: str) -> list[str]:
    kept: list[str] = []
    skipped: int | None = None
    for line in lines:
        if skipped is not None and indentation(line) > skipped:
            continue
        block = PLATFORM_BLOCK.match(line)
        skipped = len(block.group(1)) if block and block.group(2) != platform else None
        if skipped is None:
            kept.append(line)
    return kept


def entries(lines: list[str]) -> list[list[str]]:
    """The lines of each entry of a section: of a library, or of a set of constants."""
    found: list[list[str]] = []
    for line in lines:
        if ENTRY.match(line) or not found:
            found.append([])
        found[-1].append(line)
    return found


def platform_lines(text: str, platform: str) -> list[str]:
    """The lines of a list that the table of one platform is generated from.

    The lists are read as text, by their indentation, as no YAML parser is in the standard library: without comments and
    empty lines, the `android:` and `ios:` blocks of the other platform, the libraries that have `modules` of the other
    platform only, the sets of `constants` that no function of the rest names, and the structs that only the other platform has.
    """
    lines = [line.rstrip() for line in text.splitlines()]
    lines = without_other_platforms([line for line in lines if line and not line.lstrip().startswith("#")], platform)
    sections: dict[str, list[str]] = {}
    for line in lines:
        if indentation(line) == 0:
            sections[line] = []
        elif sections:
            sections[next(reversed(sections))].append(line)
    if "libraries:" in sections:
        libraries = []
        for library in entries(sections["libraries:"]):
            modules = next((found.group(1) for line in library if (found := MODULES.match(line))), None)
            if modules is None or re.search(rf"\b{platform}:", modules):
                libraries += library
        sections["libraries:"] = libraries
    if "constants:" in sections:
        used = "\n".join(sections.get("libraries:", []))
        named = [constant for constant in entries(sections["constants:"]) if re.search(rf"\b(?:constant|bitmask): {re.escape(constant[0].split(':')[0].strip())}\b", used)]
        sections["constants:"] = [line for constant in named for line in constant]
    if "structs:" in sections:
        sections["structs:"] = [line for struct in entries(sections["structs:"]) if len(struct) > 1 for line in struct]
    return [line for section, content in sections.items() for line in (section, *content)]


def specifications_hash(platform: str, files: tuple[str, ...] = SPECIFICATIONS, directory: Path = FUNCTIONS_DIR) -> str:
    digest = hashlib.sha256()
    for file in files:
        digest.update("\n".join(platform_lines((directory / file).read_text(encoding="utf-8"), platform)).encode() + b"\0")
    return digest.hexdigest()[:16]


def hash_of_table(table: Path) -> str | None:
    found = HASH.search(table.read_text(encoding="utf-8")) if table.exists() else None
    return found.group(1) if found else None
