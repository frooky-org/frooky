#!/usr/bin/env python3
"""Generate the table frooky's native hooks take from the Android NDK, on any computer with an NDK.

Usage: uv run scripts/generate_android_sdk_tables.py [--ndk <path>] [--check]

Writes three tables from the lists in scripts/native_functions/ and the NDK's headers:
- frooky/agent/src/android/native/decoders/framework/androidKnownFunctions.generated.ts: the C functions with their types, which native hooks
  without `params` and `returns` are decoded with.
- frooky/agent/src/android/native/decoders/framework/androidSystemConstants.generated.ts: the constants of system calls and the errno names,
  with the values of arm64 and x86_64.
- frooky/agent/src/android/native/decoders/framework/androidKnownStructs.generated.ts: the structs of the C library with their fields, which a
  pointer to one of them is decoded with, with the layout of arm64 and x86_64.

The default NDK is $ANDROID_NDK_HOME, else the newest one in $ANDROID_HOME/ndk or $ANDROID_SDK_ROOT/ndk.

Run it with a new NDK or after changing a file of scripts/native_functions/. It downloads the headers the NDK lacks. With --check, exits with 1 if a table differs from what it would
write, without writing them. The iOS counterpart is generate_ios_sdk_tables.py.
"""

from __future__ import annotations

import argparse
import os
import re
import sys
from pathlib import Path

from sdk_tables_lib._known_structs import generate_known_structs
from sdk_tables_lib._native_functions import REPOSITORY, Toolchain, generate_known_functions, write_or_check
from sdk_tables_lib._system_constants import generate_system_constants

SCRIPT = Path(__file__).name
OUTPUT = REPOSITORY / "frooky" / "agent" / "src" / "android" / "native" / "decoders" / "framework" / "androidKnownFunctions.generated.ts"
KNOWN_STRUCTS_OUTPUT = OUTPUT.with_name("androidKnownStructs.generated.ts")
SYSTEM_CONSTANTS_OUTPUT = OUTPUT.with_name("androidSystemConstants.generated.ts")
# The architectures frooky supports, by the name Frida has for them, and the one whose types the functions get.
ARCHITECTURES = {"arm64": "aarch64", "x64": "x86_64"}
# The headers only declare the variants of fortified apps, e.g. __open_2(), for a fortified build.
FORTIFY = ["-D_FORTIFY_SOURCE=2", "-O1"]


def ndk_version(ndk: Path) -> str:
    properties = ndk / "source.properties"
    match = re.search(r"^Pkg\.Revision\s*=\s*(\S+)", properties.read_text(), re.M) if properties.is_file() else None
    if not match:
        sys.exit(f"{ndk} is no Android NDK")
    return match.group(1)


def version_key(version: str) -> list[int]:
    return [int(part) for part in re.findall(r"\d+", version)]


def default_ndk() -> Path:
    if home := os.environ.get("ANDROID_NDK_HOME"):
        return Path(home)
    for variable in ("ANDROID_HOME", "ANDROID_SDK_ROOT"):
        if sdk := os.environ.get(variable):
            ndks = sorted(Path(sdk, "ndk").glob("*/source.properties"), key=lambda path: version_key(path.parent.name))
            if ndks:
                return ndks[-1].parent
    sys.exit("No Android NDK found: set ANDROID_NDK_HOME or pass --ndk")


def toolchain(ndk: Path, architecture: str = "aarch64") -> Toolchain:
    version = ndk_version(ndk)
    prebuilt = next(iter(sorted((ndk / "toolchains" / "llvm" / "prebuilt").glob("*"))), None)
    if prebuilt is None:
        sys.exit(f"{ndk} has no clang")
    libraries = prebuilt / "sysroot" / "usr" / "lib" / "aarch64-linux-android"
    api = max(int(path.name) for path in libraries.iterdir() if path.name.isdigit())
    return Toolchain(str(prebuilt / "bin" / "clang"), [f"--target={architecture}-linux-android{api}", "-D_GNU_SOURCE", *FORTIFY], f"Android NDK {version}, API {api}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--ndk", type=Path, help="the NDK, default: $ANDROID_NDK_HOME or the newest one of the Android SDK")
    parser.add_argument("--check", action="store_true", help="exit with 1 if a table is out of date, without writing it")
    args = parser.parse_args()

    ndk = args.ndk or default_ndk()
    write_or_check(OUTPUT, generate_known_functions("android", toolchain(ndk), SCRIPT), args.check, SCRIPT)
    toolchains = {name: toolchain(ndk, architecture) for name, architecture in ARCHITECTURES.items()}
    write_or_check(SYSTEM_CONSTANTS_OUTPUT, generate_system_constants("android", toolchains, SCRIPT, "LINUX_CONSTANTS"), args.check, SCRIPT)
    write_or_check(KNOWN_STRUCTS_OUTPUT, generate_known_structs("android", toolchains, SCRIPT), args.check, SCRIPT)


if __name__ == "__main__":
    main()
