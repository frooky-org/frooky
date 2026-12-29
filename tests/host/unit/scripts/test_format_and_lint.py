from __future__ import annotations

import runpy
import sys
from pathlib import Path
from typing import Any

import pytest
import yaml

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "scripts"))

import format_and_lint
from format_and_lint import SDK_TABLES, Check, command, main, misplaced_jsdoc, stale_sdk_tables
from sdk_tables_lib._specifications import FUNCTIONS_DIR, PLATFORMS, SPECIFICATIONS, STRUCTS, SYSTEM_CONSTANTS, platform_lines, specifications_hash


def passing(name: str = "passing") -> Check:
    return Check(name, "always passes", lambda: (True, "fine"))


def failing(output: str = "the problem") -> Check:
    return Check("failing", "always fails", lambda: (False, output))


@pytest.fixture
def checks(monkeypatch, tmp_path):
    def use(*selected: Check) -> None:
        monkeypatch.setattr(format_and_lint, "CHECKS", selected)

    monkeypatch.delenv("GITHUB_ACTIONS", raising=False)
    monkeypatch.setattr(format_and_lint.tempfile, "gettempdir", lambda: str(tmp_path))
    return use


LISTS = """\
constants:
  flags: [A, B]
  status:
    [OK, FAILED]
libraries:
  C library:
    modules: { android: [libc.so], ios: [libSystem.B.dylib] }
    functions:
      open: { params: [path, [flags, { decoder: { bitmask: flags } }]] }
    android:
      functions:
        prctl: { params: [option] }
    ios:
      functions:
        csops: { params: [pid] }
  Security framework:
    modules: { ios: [Security] }
    functions:
      SecItemAdd: { params: [attributes], returns: { decoder: { constant: status } } }
"""


def write_lists(directory: Path, text: str = LISTS) -> None:
    for file in (*SPECIFICATIONS, *SYSTEM_CONSTANTS, *STRUCTS):
        (directory / file).write_text(text, encoding="utf-8")


def test_specifications_hash_changes_with_a_function_but_not_with_a_comment(tmp_path):
    write_lists(tmp_path)
    first = specifications_hash("android", directory=tmp_path)
    write_lists(tmp_path, LISTS.replace("libraries:\n", "# A comment.\nlibraries:  \n\n"))
    assert specifications_hash("android", directory=tmp_path) == first
    write_lists(tmp_path, LISTS.replace("      open:", "      close: { params: [fd] }\n      open:"))
    assert specifications_hash("android", directory=tmp_path) != first


@pytest.mark.parametrize(
    ("change", "platforms"),
    [
        (("        prctl: { params: [option] }", "        prctl: { params: [option, arg2] }"), {"android"}),
        (("        csops: { params: [pid] }", "        csops: { params: [pid, ops] }"), {"ios"}),
        (("      SecItemAdd: { params: [attributes]", "      SecItemAdd: { params: [attributes, result]"), {"ios"}),
        (("    [OK, FAILED]", "    [OK, FAILED, DENIED]"), {"ios"}),
        (("  flags: [A, B]", "  flags: [A, B, C]"), {"android", "ios"}),
        (("      open: { params: [path,", "      open: { params: [pathname,"), {"android", "ios"}),
    ],
)
def test_specifications_hash_only_changes_for_the_platform_of_a_change(tmp_path, change, platforms):
    write_lists(tmp_path)
    before = {platform: specifications_hash(platform, directory=tmp_path) for platform in PLATFORMS}
    assert change[0] in LISTS
    write_lists(tmp_path, LISTS.replace(*change))
    assert {platform for platform in PLATFORMS if specifications_hash(platform, directory=tmp_path) != before[platform]} == platforms


def without_other_platforms(node: Any, platform: str) -> Any:
    if isinstance(node, dict):
        # The line of `modules` has those of both platforms, and the hash keeps it as it is.
        return {key: value if key == "modules" else without_other_platforms(value, platform) for key, value in node.items() if key not in PLATFORMS or key == platform}
    return [without_other_platforms(value, platform) for value in node] if isinstance(node, list) else node


def named_constants(node: Any) -> set[str]:
    if isinstance(node, dict):
        decoder = node.get("decoder")
        return set(decoder.values()) if isinstance(decoder, dict) else set().union(*map(named_constants, node.values()))
    return set().union(*map(named_constants, node)) if isinstance(node, list) else set()


@pytest.mark.parametrize("platform", PLATFORMS)
@pytest.mark.parametrize("file", [*SPECIFICATIONS, *SYSTEM_CONSTANTS, *STRUCTS])
def test_platform_lines_are_what_a_yaml_parser_reads_for_the_platform(file, platform):
    text = (FUNCTIONS_DIR / file).read_text(encoding="utf-8")
    expected = yaml.safe_load(text)
    if "libraries" in expected:
        expected["libraries"] = {title: library for title, library in expected["libraries"].items() if "modules" not in library or platform in library["modules"]}
    expected = without_other_platforms(expected, platform)
    if "constants" in expected:
        expected["constants"] = {name: values for name, values in expected["constants"].items() if name in named_constants(expected["libraries"])}
    if "structs" in expected:
        expected["structs"] = {name: struct for name, struct in expected["structs"].items() if struct}
    assert yaml.safe_load("\n".join(platform_lines(text, platform))) == expected


def test_stale_sdk_tables_names_the_table_and_its_generator(tmp_path):
    lists = tmp_path / "lists"
    lists.mkdir()
    write_lists(lists)
    for table, (platform, files) in SDK_TABLES.items():
        (tmp_path / table).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / table).write_text(f"// SDK: some\n// Functions: sha256 {specifications_hash(platform, files, lists)}\n\nexport const TABLE = [];\n", encoding="utf-8")
    assert stale_sdk_tables(tmp_path, lists) == (True, "")
    write_lists(lists, LISTS.replace("        csops: { params: [pid] }", "        csops: { params: [pid, ops] }"))
    ios = [table for table, (platform, _) in SDK_TABLES.items() if platform == "ios"]
    stale, output = stale_sdk_tables(tmp_path, lists)
    assert stale is False
    assert output.splitlines()[0] == f"{ios[0]} is older than platform.yaml, third_party.yaml of scripts/native_functions/: run `uv run scripts/generate_ios_sdk_tables.py` on a Mac"
    assert [line.split(" ")[0] for line in output.splitlines()] == ios
    (tmp_path / ios[0]).unlink()
    assert stale_sdk_tables(tmp_path, lists)[0] is False


def test_sdk_tables_of_the_repository_are_not_stale():
    assert stale_sdk_tables() == (True, "")


def test_misplaced_jsdoc_allows_only_the_schema_types(tmp_path):
    names = [
        "frooky/agent/src/shared/input/inputSettings.ts",
        "frooky/agent/src/shared/output/frookyOutput.ts",
        "frooky/agent/src/shared/frookySettings.ts",
        "frooky/agent/src/shared/native/hook/nativeHook.ts",
    ]
    for name in names:
        (tmp_path / name).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / name).write_text("const a = 1;\n  /** Documented. */\nconst b = 2;\n", encoding="utf-8")
    assert misplaced_jsdoc(tmp_path, names) == ["frooky/agent/src/shared/native/hook/nativeHook.ts:2: JSDoc comment"]


def test_misplaced_jsdoc_ignores_glob_patterns_and_plain_comments(tmp_path):
    (tmp_path / "build.ts").write_text('const files = "src/**/*.ts";\n// A comment.\n/* Another one. */\n', encoding="utf-8")
    assert misplaced_jsdoc(tmp_path, ["build.ts"]) == []


def test_command_reports_a_missing_program():
    passed, output = command("no-such-program-of-frooky", "--version")()
    assert not passed
    assert "no-such-program-of-frooky isn't installed" in output


def test_command_returns_the_output_and_whether_it_passed():
    assert command(sys.executable, "-c", "print('out')")()[0] is True
    passed, output = command(sys.executable, "-c", "import sys; print('out'); sys.exit(3)")()
    assert not passed
    assert output.endswith("out\n")


def test_main_passes_when_all_checks_pass(checks, capsys):
    checks(passing("one"), passing("two"))
    assert main([]) == 0
    assert "All 2 checks passed." in capsys.readouterr().out


def test_main_names_the_failed_checks_and_prints_their_output(checks, capsys):
    checks(passing(), failing())
    assert main([]) == 1
    output = capsys.readouterr().out
    assert "FAIL  failing" in output
    assert "the problem" in output
    assert "fine" not in output
    assert "1 of 2 checks failed: failing" in output


def test_main_runs_only_the_named_checks(checks, capsys):
    checks(passing(), failing())
    assert main(["passing"]) == 0
    assert "failing" not in capsys.readouterr().out


def test_main_rejects_an_unknown_check(checks, capsys):
    checks(passing())
    with pytest.raises(SystemExit) as error:
        main(["nope"])
    assert error.value.code == 2
    assert "unknown check: nope (known: passing)" in capsys.readouterr().err


def test_main_reports_a_check_that_raises_and_still_runs_the_others(checks, capsys):
    def raises() -> tuple[bool, str]:
        raise FileNotFoundError("git")

    checks(Check("raising", "can't run", raises), passing())
    assert main([]) == 1
    output = capsys.readouterr().out
    assert "ok    passing" in output
    assert "FileNotFoundError: git" in output


def test_main_prints_the_end_of_a_long_output_and_writes_all_of_it_to_a_file(checks, capsys, tmp_path):
    lines = [f"line {number}" for number in range(1, 201)]
    checks(failing("\n".join(lines)))
    assert main([]) == 1
    output = capsys.readouterr().out.splitlines()
    log = tmp_path / "frooky-format-and-lint" / "failing.log"
    assert f"The last 60 of 200 lines, all of them in {log}:" in output
    assert "line 141" in output
    assert "line 140" not in output
    assert log.read_text(encoding="utf-8").splitlines() == lines


def test_main_prints_the_whole_output_on_github(checks, capsys, monkeypatch):
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    checks(failing("\n".join(f"line {number}" for number in range(1, 201))))
    assert main([]) == 1
    assert "line 1\n" in capsys.readouterr().out


def test_every_check_has_a_unique_name():
    names = [each.name for each in format_and_lint.CHECKS]
    assert len(names) == len(set(names))


@pytest.mark.parametrize("environment, expected", [(None, ".venv"), ("", ".venv"), ("other/venv", "other/venv"), ("absolute", "absolute")])
def test_tools_come_from_the_environment_of_uv(monkeypatch, tmp_path, environment, expected):
    monkeypatch.delenv("UV_PROJECT_ENVIRONMENT", raising=False)
    if environment is not None:
        monkeypatch.setenv("UV_PROJECT_ENVIRONMENT", str(tmp_path) if environment == "absolute" else environment)
    directory = tmp_path if expected == "absolute" else format_and_lint.REPOSITORY / expected
    script = runpy.run_path(str(format_and_lint.__file__))
    assert script["VENV_BIN"].parent == directory
    assert script["TOOL_PATH"].startswith(str(script["VENV_BIN"]))
