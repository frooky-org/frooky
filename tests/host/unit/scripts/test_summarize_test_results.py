from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).parents[4] / ".github" / "scripts" / "summarize-test-results.py"
TEST_FILE = "tests/host/unit/test_cli.py"


def _load_script():
    # The name of the file has dashes, so `import` can't load it.
    spec = importlib.util.spec_from_file_location("summarize_test_results", SCRIPT)
    assert spec is not None
    assert spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


summarize = _load_script()


def _test_report(**fields):
    return {"$report_type": "TestReport", "nodeid": f"{TEST_FILE}::test_help", "location": [TEST_FILE, 9, "test_help"], "when": "call", "outcome": "passed", "duration": 0.5, "start": 1, "stop": 2, **fields}


def _failure(*frames):
    entries = [{"data": {"lines": [f"E  failed in {path}"], "reprfileloc": {"path": path, "lineno": line, "message": "AssertionError"}}} for path, line in frames]
    return {"outcome": "failed", "longrepr": {"reprcrash": {"message": "failed"}, "reprtraceback": {"reprentries": entries}}}


def _run(monkeypatch, capsys, tmp_path, kind, report):
    path = tmp_path / "report"
    path.write_text(report, encoding="utf-8")
    monkeypatch.setenv("GITHUB_STEP_SUMMARY", str(tmp_path / "summary.md"))
    monkeypatch.setattr(sys, "argv", ["summarize-test-results.py", kind, str(path), "Title"])
    assert summarize.main() == 0
    return capsys.readouterr().out, (tmp_path / "summary.md").read_text(encoding="utf-8")


@pytest.mark.parametrize(
    ("failure", "line"),
    [
        (_failure((TEST_FILE, 12)), 12),
        (_failure((f"/home/runner/work/frooky/{TEST_FILE}", 12)), 12),
        (_failure((TEST_FILE, 12), ("frooky/cli.py", 300)), 12),
        (_failure(("tests/host/integration/conftest.py", 700)), 10),
        ({"outcome": "failed", "longrepr": "Timeout"}, 10),
    ],
    ids=["the line in the test", "an absolute path", "a failure in the code under test", "a failure in a fixture", "without a traceback"],
)
def test_annotates_a_failed_pytest_test_at_its_line(monkeypatch, capsys, tmp_path, failure, line):
    out, summary = _run(monkeypatch, capsys, tmp_path, "pytest", json.dumps(_test_report(**failure)))

    assert out.startswith(f"::error file={TEST_FILE},line={line},title={TEST_FILE} › test_help::")
    assert "## Title: ❌ Failed" in summary
    assert f"<code>{TEST_FILE}:{line}</code>" in summary


def test_passed_and_skipped_pytest_tests_have_no_annotation(monkeypatch, capsys, tmp_path):
    skipped = _test_report(nodeid=f"{TEST_FILE}::test_other", outcome="skipped", longrepr=["conftest.py", 1, "Skipped: no device"])
    out, summary = _run(monkeypatch, capsys, tmp_path, "pytest", "\n".join(json.dumps(entry) for entry in (_test_report(), skipped)))

    assert out == ""
    assert "## Title: ✅ Passed" in summary
    assert "| 2 | 1 | 0 | 0 | 1 | 1.00 s |" in summary


def test_annotates_a_failed_agent_test_at_its_line(monkeypatch, capsys, tmp_path):
    failed = {"name": "hexes", "status": "failed", "durationMs": 3, "location": {"file": "src/shared/bytes.test.ts", "line": 7}, "error": {"message": "Expected 1", "stack": "Error: Expected 1\n    at x"}}
    suite = {"name": "src/shared/bytes.test.ts", "status": "failed", "testResult": {"children": [{"name": "toHex()", "children": [failed]}]}}
    out, summary = _run(monkeypatch, capsys, tmp_path, "frida-test", json.dumps({"durationMs": 1500, "testSuitesResults": [suite]}))

    assert out.startswith("::error file=frooky/agent/src/shared/bytes.test.ts,line=7,title=src/shared/bytes.test.ts › toHex() › hexes::Expected 1")
    assert "## Title: ❌ Failed" in summary


def test_a_missing_report_is_a_summary_of_its_own(monkeypatch, capsys, tmp_path):
    out, summary = _run(monkeypatch, capsys, tmp_path, "pytest", "")

    assert out == ""
    assert "## Title: ❌ No results" in summary
