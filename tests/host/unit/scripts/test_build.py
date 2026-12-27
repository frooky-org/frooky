from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest

REPOSITORY = Path(__file__).resolve().parents[4]
AGENT_DIR = REPOSITORY / "frooky" / "agent"


pytestmark = pytest.mark.skipif(shutil.which("node") is None or not (AGENT_DIR / "node_modules" / "ajv").exists(), reason="needs Node.js and the agent's packages")


@pytest.fixture
def agent(tmp_path):
    """A copy, as the build writes into the folder of the agent. Of its code, it only has the place for the hook files."""
    agent = tmp_path / "agent"
    shutil.copytree(AGENT_DIR / "scripts", agent / "scripts")
    shutil.copy(AGENT_DIR / "package.json", agent)
    for name in ("frooky-config.schema.json", "ios-enums.json"):
        shutil.copy(REPOSITORY / "frooky" / name, tmp_path)
    (agent / "node_modules").symlink_to(AGENT_DIR / "node_modules", target_is_directory=True)
    (agent / "src" / "android").mkdir(parents=True)
    (agent / "src" / "android" / "index.frida.ts").write_text("//%%% REPLACE START\n//%%% REPLACE STOP\n")
    return agent


def build(agent, *options):
    return subprocess.run(["node", "scripts/build.js", "android", "-t", "frida", "hooks.yaml", *options], cwd=agent, capture_output=True, text=True)


def test_the_build_of_a_standalone_agent_prints_only_the_problems_of_a_hook_file(agent):
    (agent / "hooks.yaml").write_text("hookCollections: 1\n")

    result = build(agent)

    assert result.returncode == 1
    assert result.stderr.startswith("Error: Invalid hook file hooks.yaml:")


def test_a_standalone_agent_gets_large_constants_exactly(agent):
    (agent / "hooks.yaml").write_text("hookCollections: [{ module: libc.so, hooks: [{ symbol: f, params: [[uint64_t, { decoder: { constant: { INVALID: 0xffffffffffffffff } } }]] }] }]\n")

    result = build(agent, "--type-check", "none", "--keep-build-dir")

    assert (result.returncode, result.stderr) == (0, "")
    assert '"INVALID":{"$integer":"18446744073709551615"}' in (agent / "src" / "build-android" / "index.frida.ts").read_text()


def test_a_new_decoder_is_only_one_file(agent):
    folder = agent / "src" / "android" / "java" / "decoders"
    folder.mkdir(parents=True)
    (folder / "javaDecoder.ts").write_text("export abstract class JavaDecoder {}\n")
    (folder / "javaSessionDecoder.ts").write_text('export class SessionDecoder extends JavaDecoder {\n  static override readonly types = ["com.example.Session"];\n}\n')

    def lists(*options):
        return subprocess.run(["node", "scripts/generateDecoderLists.js", *options], cwd=agent, capture_output=True, text=True)

    outdated = lists("--check")
    assert (outdated.returncode, outdated.stderr.split(".")[0]) == (1, "Outdated: android/java/decoders/framework/decoders")
    assert lists().returncode == 0
    generated = (folder / "framework" / "decoders.generated.ts").read_text()
    assert 'import { SessionDecoder } from "../javaSessionDecoder";' in generated
    assert "export const JAVA_DECODERS: DecoderClasses = {\n  SessionDecoder,\n};" in generated
    assert "JavaDecoder" not in generated
    assert lists("--check").returncode == 0
