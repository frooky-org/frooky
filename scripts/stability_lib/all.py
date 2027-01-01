"""Run all stability tests on several devices at the same time (docs/develop.md)."""

from __future__ import annotations

import argparse
import subprocess
import sys

from device_lib._device import ROOT
from device_lib._device_selection import add_common_args, add_selection_args, apply_adb_host, select_devices

from stability_lib.start import can_spawn

COMMANDS = ("session", "watch", "load", "start")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    add_common_args(parser)
    add_selection_args(parser, allow_all=True)
    args = parser.parse_args()
    apply_adb_host(args.adb_host)
    devices = select_devices(args, default_all=False)
    commands = [command for command in COMMANDS if command != "start" or any(can_spawn(device) for device in devices)]
    # Each of them waits until no other one runs on its device.
    processes = {command: subprocess.Popen([sys.executable, str(ROOT / "scripts" / "stability.py"), command, *sys.argv[1:]], cwd=ROOT) for command in commands}
    failed = [command for command, process in processes.items() if process.wait() != 0]
    print(f"\nFAILED: {', '.join(failed)}" if failed else "\nAll stability tests passed")
    return 1 if failed else 0
