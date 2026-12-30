"""An earlier version of frooky next to the working tree, so that a script can run both and compare them."""

from __future__ import annotations

import filecmp
import os
import shutil
import subprocess
import sys
import tempfile
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from device_lib._device import ROOT
from device_lib._device_config import without_frida_section

DEVICE_CONFIG = "frooky-devices.yaml"
AGENT = Path("frooky") / "agent"


def last_release() -> str:
    """The newest tag that is an ancestor of HEAD, without the one of HEAD itself."""
    return subprocess.run(["git", "describe", "--tags", "--abbrev=0", "HEAD^"], cwd=ROOT, capture_output=True, text=True, check=True).stdout.strip()


def _install_packages(copy: Path) -> None:
    packages = ROOT / AGENT / "node_modules"
    if packages.is_dir() and filecmp.cmp(ROOT / AGENT / "package-lock.json", copy / AGENT / "package-lock.json", shallow=False):
        (copy / AGENT / "node_modules").symlink_to(packages, target_is_directory=True)
    else:
        subprocess.run([shutil.which("npm") or "npm", "ci", "--silent"], cwd=copy / AGENT, check=True)


def _copy_device_config(copy: Path) -> None:
    text = (ROOT / DEVICE_CONFIG).read_text(encoding="utf-8")
    # A version without this section rejects the file. It can't connect to an app that requires a token or TLS.
    reader = copy / "scripts" / "device_lib" / "_device_config.py"
    if not reader.is_file() or "FRIDA_SECTION" not in reader.read_text(encoding="utf-8"):
        text = without_frida_section(text)
    (copy / DEVICE_CONFIG).touch(mode=0o600)
    (copy / DEVICE_CONFIG).write_text(text, encoding="utf-8")


def python_environment(copy: Path) -> dict[str, str]:
    """For a run of the Python code of the copy with the packages of the working tree."""
    return {**os.environ, "PYTHONPATH": str(copy)}


@contextmanager
def baseline(ref: str) -> Iterator[Path]:
    """A clone of this repository at `ref` in a temporary folder, with the packages of the agent, but without a built agent."""
    with tempfile.TemporaryDirectory(prefix="frooky-baseline-") as folder:
        copy = Path(folder) / "frooky"
        subprocess.run(["git", "clone", "--quiet", "--shared", "--no-checkout", str(ROOT), str(copy)], check=True)
        # The clone only has the branches of the working tree as remote ones, so the commit is looked up here.
        commit = subprocess.run(["git", "rev-parse", "--verify", f"{ref}^{{commit}}"], cwd=ROOT, capture_output=True, text=True, check=False)
        if commit.returncode:
            sys.exit(f"Unknown version: {ref} (a tag, a branch or a commit)")
        subprocess.run(["git", "checkout", "--quiet", "--detach", commit.stdout.strip()], cwd=copy, check=True)
        if (ROOT / DEVICE_CONFIG).is_file():
            _copy_device_config(copy)
        _install_packages(copy)
        yield copy
