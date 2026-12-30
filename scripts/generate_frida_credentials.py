#!/usr/bin/env python3
"""Generate the token and the TLS certificate with which Frida can listen on the network (docs/develop.md)."""

from __future__ import annotations

import argparse
import os
import secrets
import subprocess
import sys
import tempfile
from pathlib import Path

from device_lib import _device_config
from device_lib._device_config import TOKEN_VARIABLE, has_frida_section, without_frida_section

VALID_DAYS = 3650


def generate_certificate() -> tuple[str, str]:
    """The certificate and its private key, as PEM."""
    with tempfile.TemporaryDirectory() as folder:
        key, certificate = Path(folder, "key.pem"), Path(folder, "certificate.pem")
        command = ["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", str(VALID_DAYS), "-subj", "/CN=frooky", "-keyout", str(key), "-out", str(certificate)]
        try:
            subprocess.run(command, check=True, capture_output=True, text=True)
        except FileNotFoundError:
            sys.exit("openssl not found on the PATH")
        except subprocess.CalledProcessError as err:
            sys.exit(f"openssl failed: {err.stderr.strip()}")
        return certificate.read_text(encoding="utf-8"), key.read_text(encoding="utf-8")


def write_private(path: Path, text: str) -> None:
    """Only the user can read the file, from the moment it exists."""
    descriptor, unfinished = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    with os.fdopen(descriptor, "w", encoding="utf-8") as file:
        file.write(text)
    Path(unfinished).replace(path)


def frida_section(token: str | None, certificate: str, key: str) -> str:
    def block(name: str, pem: str) -> list[str]:
        return [f"  {name}: |", *(f"    {line}" for line in pem.strip().splitlines())]

    token_line = [f'  token: "{token}"'] if token else []
    return "\n".join(["frida:", *token_line, *block("certificate", certificate), *block("private-key", key)]) + "\n"


def write_folder(folder: Path, token: str, certificate: str, key: str) -> None:
    folder.mkdir(parents=True, exist_ok=True)
    files = {"token": token + "\n", "certificate.pem": certificate, "key.pem": key, "server.pem": certificate + key}
    if existing := [name for name in files if (folder / name).exists()]:
        sys.exit(f"{folder} already has {', '.join(existing)}: choose another folder")
    for name, text in files.items():
        write_private(folder / name, text)
    print(f"Written to {folder}:")
    print("  server.pem       for `frida-server --certificate`, or `certificate` in the config of Frida Gadget. It has the private key")
    print("  key.pem          the private key alone, e.g. as the path in `private-key` of frooky-devices.yaml")
    print("  certificate.pem  for the computer that connects, as $FRIDA_CERTIFICATE or `frooky --certificate`")
    print(f"  token            for both sides, as ${TOKEN_VARIABLE} on the computer that connects")


def write_config(token: str, certificate: str, key: str, *, force: bool, print_token: bool) -> None:
    config = _device_config.DEVICE_CONFIG_PATH
    text = config.read_text(encoding="utf-8") if config.is_file() else ""
    if has_frida_section(text) and not force:
        sys.exit(f"{config.name} already has the section `frida:`. --force replaces it: then build and install every app with Frida Gadget again")
    entries = without_frida_section(text).rstrip()
    write_private(config, (entries + "\n\n" if entries else "") + frida_section(None if print_token else token, certificate, key))
    print(f"Written to {config.name}: the {'' if print_token else 'token, the '}certificate and its private key")
    print(f"WARNING: the {'private key is' if print_token else 'token and the private key are'} in {config.name} as plain text. Who can read the file can connect to the apps, or pretend to be one.", file=sys.stderr)
    if print_token:
        print(f"\nThe token isn't stored. Set it wherever you build and test:\n  export {TOKEN_VARIABLE}={token}")
    print(
        "\nNext:"
        "\n1. Build and install the apps with Frida Gadget again, e.g.:"
        "\n   uv run scripts/target_apps.py build -p ios --sdk device --gum-graft --gadget-address 0.0.0.0"
        "\n   uv run scripts/devices.py install --platform ios"
        f"\n2. Copy the section `frida:` into {config.name} on your other computers. One that only runs the tests doesn't need `private-key`."
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--force", action="store_true", help="Replace the credentials in frooky-devices.yaml")
    parser.add_argument("--print-token", action="store_true", help=f"Print the token instead of writing it into frooky-devices.yaml, to set it as ${TOKEN_VARIABLE}")
    parser.add_argument("-o", "--output", type=Path, metavar="FOLDER", help="Only write the files into this folder, e.g. for your own app or frida-server. Leaves frooky-devices.yaml as it is")
    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    if args.output and (args.force or args.print_token):
        parser.error("-o can't be used with --force or --print-token")
    token = secrets.token_urlsafe(32)
    certificate, key = generate_certificate()
    if args.output:
        write_folder(args.output, token, certificate, key)
    else:
        write_config(token, certificate, key, force=args.force, print_token=args.print_token)
    return 0


if __name__ == "__main__":
    sys.exit(main())
