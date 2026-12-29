#!/usr/bin/env python3
"""Run the formatting, lint and type checks and the checks of the docs and generated files at the same time, and print one line per check (docs/develop.md)."""

from __future__ import annotations

import argparse
import fnmatch
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from pathlib import Path

from sdk_tables_lib._specifications import SPECIFICATIONS, STRUCTS, SYSTEM_CONSTANTS, hash_of_table, specifications_hash

REPOSITORY = Path(__file__).resolve().parents[1]
AGENT_DIR = REPOSITORY / "frooky" / "agent"
# uv takes a relative path from the root of the repository too.
VENV_BIN = REPOSITORY / (os.environ.get("UV_PROJECT_ENVIRONMENT") or ".venv") / ("Scripts" if os.name == "nt" else "bin")
NODE_BIN = AGENT_DIR / "node_modules" / ".bin"
TOOL_PATH = os.pathsep.join([str(VENV_BIN), str(NODE_BIN), os.environ.get("PATH", "")])
PRETTIER_CACHE = "frooky/agent/node_modules/.cache/prettier-repository"
PRETTIER_GLOB = "**/*.{ts,js,mjs,cjs,json,md}"
JSDOC = re.compile(r"^\s*/\*\*")
# The input and output types: generateJsonSchema.ts turns their JSDoc comments into the descriptions of the JSON schemas.
JSDOC_FILES = (
    "frooky/agent/src/shared/frookyMetadata.ts",
    "frooky/agent/src/shared/frookySettings.ts",
    "frooky/agent/src/shared/decoders/framework/decodable.ts",
    "frooky/agent/src/shared/input/*.ts",
    "frooky/agent/src/shared/output/*.ts",
)
# The tables generated from scripts/native_functions/: the platform and the lists each one is made from.
SDK_TABLES = {
    "frooky/agent/src/android/native/decoders/framework/androidKnownFunctions.generated.ts": ("android", SPECIFICATIONS),
    "frooky/agent/src/ios/native/decoders/framework/iosKnownFunctions.generated.ts": ("ios", SPECIFICATIONS),
    "frooky/agent/src/android/native/decoders/framework/androidSystemConstants.generated.ts": ("android", SYSTEM_CONSTANTS),
    "frooky/agent/src/ios/native/decoders/framework/iosSystemConstants.generated.ts": ("ios", SYSTEM_CONSTANTS),
    "frooky/agent/src/android/native/decoders/framework/androidKnownStructs.generated.ts": ("android", STRUCTS),
    "frooky/agent/src/ios/native/decoders/framework/iosKnownStructs.generated.ts": ("ios", STRUCTS),
}
OUTPUT_TAIL = 60

Outcome = tuple[bool, str]


@dataclass(frozen=True)
class Check:
    name: str
    checks: str
    run: Callable[[], Outcome]


@dataclass(frozen=True)
class Result:
    check: Check
    passed: bool
    output: str
    seconds: float


def command(*args: str, cwd: Path = REPOSITORY, shown_args: tuple[str, ...] | None = None) -> Callable[[], Outcome]:
    def run() -> Outcome:
        shown = f"$ {' '.join(shown_args or args)}" + ("\n" if cwd == REPOSITORY else f"   (in {cwd.relative_to(REPOSITORY).as_posix()})\n")
        # The full path, because Windows only resolves .cmd wrappers from PATH through a shell.
        executable = shutil.which(args[0], path=TOOL_PATH)
        if executable is None:
            return False, f"{shown}{args[0]} isn't installed, or not on the PATH."
        env = {**os.environ, "PATH": TOOL_PATH}
        result = subprocess.run([executable, *args[1:]], cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, encoding="utf-8", errors="replace")
        return result.returncode == 0, shown + result.stdout

    return run


def repository_files(*patterns: str) -> list[str]:
    listed = subprocess.run(["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", *patterns], cwd=REPOSITORY, capture_output=True, encoding="utf-8", check=True).stdout.split("\0")
    return [name for name in listed if name and (REPOSITORY / name).is_file()]


def misplaced_jsdoc(root: Path, names: list[str]) -> list[str]:
    elsewhere = [name for name in names if not any(fnmatch.fnmatchcase(name, pattern) for pattern in JSDOC_FILES)]
    return [f"{name}:{number}: JSDoc comment" for name in elsewhere for number, line in enumerate((root / name).read_text(encoding="utf-8").splitlines(), 1) if JSDOC.match(line)]


def stale_sdk_tables(root: Path = REPOSITORY, directory: Path | None = None) -> Outcome:
    stale = []
    for table, (platform, lists) in SDK_TABLES.items():
        expected = specifications_hash(platform, lists, directory) if directory else specifications_hash(platform, lists)
        if hash_of_table(root / table) != expected:
            mac = " on a Mac" if platform == "ios" else ""
            stale.append(f"{table} is older than {', '.join(lists)} of scripts/native_functions/: run `uv run scripts/generate_{platform}_sdk_tables.py`{mac}")
    return not stale, "\n".join(stale)


def rule(find: Callable[[Path, list[str]], list[str]], *patterns: str, fix: str) -> Callable[[], Outcome]:
    def run() -> Outcome:
        problems = find(REPOSITORY, repository_files(*patterns))
        return not problems, "\n".join([*problems, fix]) if problems else ""

    return run


def prettier_check() -> Outcome:
    flags = ("prettier", "--cache", "--cache-strategy", "metadata", "--cache-location", PRETTIER_CACHE, "--check")
    targets = [PRETTIER_GLOB] if os.name == "nt" else repository_files("*.ts", "*.js", "*.mjs", "*.cjs", "*.json", "*.md")
    return command(*flags, *targets, shown_args=(*flags, f'"{PRETTIER_GLOB}"'))()


CHECKS = (
    Check("ruff", "Python lint", command("ruff", "check", ".")),
    Check("ruff-format", "Python formatting", command("ruff", "format", "--check", ".")),
    Check("pyright", "Python types of frooky/, scripts/, tests/host/ and tests/conftest.py", command("pyright", "--threads", "4")),
    Check("typecheck", "TypeScript types of the agent, its tests and scripts", command("tsc", "--noEmit", cwd=AGENT_DIR)),
    Check("oxlint", "TypeScript lint of the agent, its tests and scripts", command("oxlint", cwd=AGENT_DIR)),
    Check("prettier", "formatting of TypeScript, JavaScript, JSON and Markdown", prettier_check),
    Check("markdownlint", "Markdown lint", command("markdownlint-cli2")),
    Check("docs", "links and tables of contents of the Markdown files", command(sys.executable, ".agents/skills/write-docs/check_docs.py")),
    Check("schema", "the generated JSON schemas match the input and output types", command("tsx", "scripts/generateJsonSchema.ts", "--check", cwd=AGENT_DIR)),
    Check("decoder-lists", "the generated lists of the decoder classes match the decoders/ folders", command("node", "scripts/generateDecoderLists.js", "--check", cwd=AGENT_DIR)),
    Check("sdk-tables", "the tables of known C functions, structs and system constants are generated from the current scripts/native_functions/", stale_sdk_tables),
    Check("jsdoc", "JSDoc comments only in the input and output schema types", rule(misplaced_jsdoc, "frooky/agent/*.ts", fix="Use // comments: JSDoc is for the input and output types, which become the JSON schemas.")),
)


def run_check(check: Check) -> Result:
    start = time.monotonic()
    try:
        passed, output = check.run()
    # One check that can't run must not hide the results of the others.
    except Exception as error:
        passed, output = False, f"{type(error).__name__}: {error}"
    return Result(check, passed, output.rstrip(), time.monotonic() - start)


def report(result: Result, whole: bool, log_dir: Path) -> str:
    lines = result.output.splitlines()
    heading = f"\n--- {result.check.name}: {result.check.checks} ---"
    if whole or len(lines) <= OUTPUT_TAIL:
        return "\n".join([heading, *lines])
    log_dir.mkdir(parents=True, exist_ok=True)
    log = log_dir / f"{result.check.name}.log"
    log.write_text(result.output + "\n", encoding="utf-8")
    return "\n".join([heading, f"The last {OUTPUT_TAIL} of {len(lines)} lines, all of them in {log}:", *lines[-OUTPUT_TAIL:]])


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("checks", nargs="*", metavar="check", help="only these checks (default: all, -l lists them)")
    parser.add_argument("-l", "--list", action="store_true", help="list the checks and exit")
    parser.add_argument("-v", "--verbose", action="store_true", help="print the whole output of every check, also of those that pass")
    args = parser.parse_args(argv)
    width = max(len(check.name) for check in CHECKS)
    if args.list:
        print("\n".join(f"{check.name:<{width}}  {check.checks}" for check in CHECKS))
        return 0
    by_name = {check.name: check for check in CHECKS}
    if unknown := [name for name in args.checks if name not in by_name]:
        parser.error(f"unknown check: {', '.join(unknown)} (known: {', '.join(by_name)})")
    selected = [by_name[name] for name in dict.fromkeys(args.checks)] or list(CHECKS)

    results = []
    with ThreadPoolExecutor(max_workers=len(selected)) as pool:
        for finished in as_completed([pool.submit(run_check, check) for check in selected]):
            result = finished.result()
            results.append(result)
            print(f"{'ok  ' if result.passed else 'FAIL'}  {result.check.name:<{width}}  {result.seconds:5.1f} s", flush=True)

    # GitHub shows the log of a step as a whole, so there is no file to point to.
    whole = args.verbose or "GITHUB_ACTIONS" in os.environ
    log_dir = Path(tempfile.gettempdir()) / "frooky-format-and-lint"
    failed = [result for result in results if not result.passed]
    for result in results if args.verbose else failed:
        if result.output:
            print(report(result, whole, log_dir))
    if failed:
        print(f"\n{len(failed)} of {len(results)} checks failed: {', '.join(sorted(result.check.name for result in failed))}")
        return 1
    if len(results) > 1:
        print(f"\nAll {len(results)} checks passed.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
