from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "scripts"))

import format_and_lint
from format_and_lint import KNOWN_FUNCTIONS_TABLES, Check, command, em_dashes, main, misplaced_jsdoc, stale_known_functions
from sdk_tables_lib._specifications import SPECIFICATIONS, specifications_hash

EM_DASH = "\u2014"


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


def test_em_dashes_names_file_and_line(tmp_path):
    (tmp_path / "clean.md").write_text("a - b\n", encoding="utf-8")
    (tmp_path / "dashes.ts").write_text(f"// one\n// two {EM_DASH} three\n", encoding="utf-8")
    assert em_dashes(tmp_path, ["clean.md", "dashes.ts"]) == ["dashes.ts:2: em dash"]


def test_em_dashes_skips_binary_files(tmp_path):
    (tmp_path / "image.png").write_bytes(b"\x89PNG\xff\xfe")
    assert em_dashes(tmp_path, ["image.png"]) == []


def test_specifications_hash_changes_with_a_function_but_not_with_a_comment(tmp_path):
    for file in SPECIFICATIONS:
        (tmp_path / file).write_text("libraries:\n  libc:\n    functions:\n      open: {}\n", encoding="utf-8")
    first = specifications_hash(tmp_path)
    (tmp_path / SPECIFICATIONS[0]).write_text("# A comment.\nlibraries:\n\n  libc:\n    functions:\n      open: {}  \n", encoding="utf-8")
    assert specifications_hash(tmp_path) == first
    (tmp_path / SPECIFICATIONS[0]).write_text("libraries:\n  libc:\n    functions:\n      open: {}\n      close: {}\n", encoding="utf-8")
    assert specifications_hash(tmp_path) != first


def test_stale_known_functions_names_the_table_and_its_generator(tmp_path):
    android, ios = KNOWN_FUNCTIONS_TABLES
    for table, table_hash in ((android, "aaaa"), (ios, "bbbb")):
        (tmp_path / table).parent.mkdir(parents=True)
        (tmp_path / table).write_text(f"// SDK: some\n// Functions: sha256 {table_hash}\n\nexport const KNOWN_FUNCTIONS = [];\n", encoding="utf-8")
    assert stale_known_functions(tmp_path, "aaaa") == (False, f"{ios} is older than scripts/native_functions/: run `uv run scripts/generate_ios_sdk_tables.py`")
    (tmp_path / ios).unlink()
    assert stale_known_functions(tmp_path, "aaaa")[0] is False


def test_known_functions_tables_of_the_repository_are_not_stale():
    assert stale_known_functions() == (True, "")


def test_misplaced_jsdoc_allows_only_the_input_types(tmp_path):
    names = ["frooky/agent/src/shared/inputParsing/inputSettings.ts", "frooky/agent/src/shared/frookySettings.ts", "frooky/agent/src/native/hook/nativeHook.ts"]
    for name in names:
        (tmp_path / name).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / name).write_text("const a = 1;\n  /** Documented. */\nconst b = 2;\n", encoding="utf-8")
    assert misplaced_jsdoc(tmp_path, names) == ["frooky/agent/src/native/hook/nativeHook.ts:2: JSDoc comment"]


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
