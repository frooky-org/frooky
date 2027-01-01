#!/usr/bin/env python3
"""Check that frooky stays stable: in long sessions, under load, while hook files change, and at the start of an app (docs/develop.md)."""

from __future__ import annotations

import importlib
import sys
from pathlib import Path

COMMANDS = {
    "all": "run all of them, one after the other on a device, but on all devices at the same time",
    "session": "record the examples while the app calls the hooked functions for minutes or hours, and check the memory",
    "watch": "change a hook file again and again with --watch, and check that each version records what it should",
    "load": "install, call and remove hooks as fast as possible, and check that no event is lost and no memory is kept",
    "start": "start an Android app with many hooks again and again",
}


def usage(program: str) -> str:
    commands = "\n".join(f"  {name:<9}{description}" for name, description in COMMANDS.items())
    return f"usage: {program} <command> [options]\n\n{__doc__}\n\ncommands:\n{commands}\n\n`{program} <command> -h` shows the options of a command."


def main() -> int:
    program = Path(sys.argv[0]).name
    command = sys.argv[1] if len(sys.argv) > 1 else None
    if command in ("-h", "--help"):
        print(usage(program))
        return 0
    if command not in COMMANDS:
        print(usage(program), file=sys.stderr)
        return 2
    module = importlib.import_module(f"stability_lib.{command}")
    sys.argv = [f"{program} {command}", *sys.argv[2:]]
    return module.main()


if __name__ == "__main__":
    raise SystemExit(main())
