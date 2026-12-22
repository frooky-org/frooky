"""The lists of known C functions in scripts/native_functions/ and the hash of them in the tables generated from them.

Only the standard library: format_and_lint.py imports it.
"""

from __future__ import annotations

import hashlib
import re
from pathlib import Path

FUNCTIONS_DIR = Path(__file__).resolve().parents[1] / "native_functions"
SPECIFICATIONS = ("platform.yaml", "third_party.yaml")
HASH_LINE = "// Functions: sha256 {hash}"
HASH = re.compile(r"^// Functions: sha256 (\w+)$", re.MULTILINE)


def specifications_hash(directory: Path = FUNCTIONS_DIR) -> str:
    digest = hashlib.sha256()
    for file in SPECIFICATIONS:
        # Without comments and empty lines, so that only a change of the functions asks for new tables.
        lines = [line.rstrip() for line in (directory / file).read_text(encoding="utf-8").splitlines()]
        digest.update("\n".join(line for line in lines if line and not line.lstrip().startswith("#")).encode() + b"\0")
    return digest.hexdigest()[:16]


def hash_of_table(table: Path) -> str | None:
    found = HASH.search(table.read_text(encoding="utf-8")) if table.exists() else None
    return found.group(1) if found else None
