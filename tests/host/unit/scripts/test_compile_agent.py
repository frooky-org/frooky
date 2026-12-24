from __future__ import annotations

import importlib.util
from pathlib import Path
from unittest.mock import call, patch

import pytest

SCRIPT = Path(__file__).resolve().parents[4] / "scripts" / "compile_agent.py"
spec = importlib.util.spec_from_file_location("compile_agent", SCRIPT)
assert spec is not None and spec.loader is not None
compile_agent_script = importlib.util.module_from_spec(spec)
spec.loader.exec_module(compile_agent_script)
compile_agent = compile_agent_script.compile_agent
main = compile_agent_script.main
AGENT_DIR = SCRIPT.parents[1] / "frooky" / "agent"


@pytest.fixture
def commands(monkeypatch):
    monkeypatch.setattr("shutil.which", lambda _name: "/usr/bin/npm")
    with patch("subprocess.run") as run, patch("subprocess.Popen") as popen:
        popen.return_value.wait.return_value = 0
        yield run, popen


class TestCompileAgent:
    @pytest.mark.parametrize("mode", ["dev", "prod"])
    def test_installs_the_dependencies_and_builds_both_agents(self, commands, mode):
        run, popen = commands
        compile_agent(mode)
        run.assert_called_once_with(["/usr/bin/npm", "ci"], cwd=AGENT_DIR, check=True)
        assert popen.call_args_list == [call(["/usr/bin/npm", "run", f"build:{mode}:{platform}"], cwd=AGENT_DIR) for platform in ("android", "ios")]

    def test_names_every_agent_whose_build_failed(self, commands):
        _, popen = commands
        popen.return_value.wait.return_value = 1
        with pytest.raises(SystemExit, match="failed for android, ios"):
            compile_agent("dev")
        assert popen.return_value.wait.call_count == 2

    def test_runs_the_npm_found_in_path(self, commands, monkeypatch):
        run, popen = commands
        npm = r"C:\Program Files\nodejs\npm.CMD"
        monkeypatch.setattr("shutil.which", lambda _name: npm)
        compile_agent("dev")
        assert {used.args[0][0] for used in [*run.call_args_list, *popen.call_args_list]} == {npm}

    @patch("shutil.which", return_value=None)
    def test_compile_agent_missing_npm(self, _mock_which):
        with pytest.raises(SystemExit, match=r"npm.*not found"):
            compile_agent("dev")

    @patch("pathlib.Path.is_dir", return_value=False)
    def test_compile_agent_missing_dir(self, _mock_is_dir):
        with pytest.raises(SystemExit, match="Agent directory not found"):
            compile_agent("dev")

    @patch.object(compile_agent_script, "compile_agent")
    def test_main_default_dev(self, mock_compile, monkeypatch):
        monkeypatch.setattr("sys.argv", ["compile_agent.py"])
        main()
        mock_compile.assert_called_once_with("dev")

    @patch.object(compile_agent_script, "compile_agent")
    def test_main_explicit_dev(self, mock_compile, monkeypatch):
        monkeypatch.setattr("sys.argv", ["compile_agent.py", "--dev"])
        main()
        mock_compile.assert_called_once_with("dev")

    @patch.object(compile_agent_script, "compile_agent")
    def test_main_prod(self, mock_compile, monkeypatch):
        monkeypatch.setattr("sys.argv", ["compile_agent.py", "--prod"])
        main()
        mock_compile.assert_called_once_with("prod")
