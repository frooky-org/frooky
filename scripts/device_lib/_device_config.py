from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from pathlib import Path

from device_lib._device import ADB_DEFAULT_PORT, DEFAULT_IOS_BUNDLE_ID, ROOT, Device, android_device, with_port
from device_lib._ios_host_discovery import GADGET_DEFAULT_PORT

DEVICE_CONFIG_PATH = ROOT / "frooky-devices.yaml"
# The names that Frida, frida-test and frooky use.
TOKEN_VARIABLE = "FRIDA_TOKEN"
CERTIFICATE_VARIABLE = "FRIDA_CERTIFICATE"
FRIDA_SECTION = "frida"
FRIDA_KEYS = ("token", "certificate", "private-key")
# The section with its indented lines, without a comment of the next entry.
FRIDA_SECTION_TEXT = re.compile(rf"^{FRIDA_SECTION}:.*\n?(?:[ \t]+\S.*\n?|[ \t]*\n(?=[ \t]+\S))*", re.MULTILINE)
DEVICE_CONFIG_KEYS: dict[str, type] = {"gadget": str, "simulator": bool, "adb": str, "serial": str}


class DeviceConfigError(Exception):
    pass


@dataclass(frozen=True)
class FridaCredentials:
    """How to connect to a Frida Gadget that requires a token or TLS."""

    token: str | None = field(default=None, repr=False)
    # PEM, without the private key.
    certificate: str | None = None
    # Only for the build of an app with Frida Gadget.
    private_key: str | None = field(default=None, repr=False)

    def options(self) -> dict[str, str]:
        """For `add_remote_device()` of Frida."""
        return {name: value for name, value in (("token", self.token), ("certificate", self.certificate)) if value}

    def env(self) -> dict[str, str]:
        """For frooky and frida-test."""
        return {name: value for name, value in ((TOKEN_VARIABLE, self.token), (CERTIFICATE_VARIABLE, self.certificate)) if value}


def has_frida_section(text: str) -> bool:
    return bool(FRIDA_SECTION_TEXT.search(text))


def without_frida_section(text: str) -> str:
    return FRIDA_SECTION_TEXT.sub("", text)


def _config_address(where: str, key: str, address: str, default_port: int) -> str:
    match = re.fullmatch(r"[^\s:/]+(?::(\d{1,5}))?", address)
    if not match or (match[1] and not 0 < int(match[1]) < 65536):
        raise DeviceConfigError(f"{where}: '{key}' must be <host> or <host>:<port>, not '{address}'")
    return with_port(address, default_port)


def _configured_device(name: object, entry: object, file_name: str) -> Device:
    where = f"{file_name}: entry '{name}'"
    if not isinstance(name, str):
        raise DeviceConfigError(f"{where}: the name must be text, put it in quotes")
    if not isinstance(entry, dict):
        raise DeviceConfigError(f"{where}: expected {{ gadget: <host> }} or {{ adb: <host>, serial: <serial> }}")
    for key, value in entry.items():
        if key not in DEVICE_CONFIG_KEYS:
            raise DeviceConfigError(f"{where}: unknown key '{key}' (allowed: {', '.join(DEVICE_CONFIG_KEYS)})")
        if not isinstance(value, DEVICE_CONFIG_KEYS[key]):
            expected = "true or false" if DEVICE_CONFIG_KEYS[key] is bool else "text, put it in quotes"
            raise DeviceConfigError(f"{where}: '{key}' must be {expected}")
    if ("gadget" in entry) == ("adb" in entry):
        raise DeviceConfigError(f"{where}: needs either 'gadget' or 'adb'")

    if "gadget" in entry:
        if "serial" in entry:
            raise DeviceConfigError(f"{where}: 'serial' only applies to 'adb'")
        return Device(
            id=name,
            platform="ios",
            kind="simulator" if entry.get("simulator") else "device",
            frida_mode="gadget",
            frida_host=_config_address(where, "gadget", entry["gadget"], GADGET_DEFAULT_PORT),
            frida_target="Gadget",
            bundle_id=DEFAULT_IOS_BUNDLE_ID,
            configured=True,
        )

    if "simulator" in entry:
        raise DeviceConfigError(f"{where}: 'simulator' only applies to 'gadget'")
    serial = entry.get("serial")
    if not serial:
        raise DeviceConfigError(f"{where}: 'adb' needs the 'serial' of the device")
    return android_device(name, serial, adb_server=_config_address(where, "adb", entry["adb"], ADB_DEFAULT_PORT), configured=True)


def _read_config(path: Path) -> dict[object, object]:
    if not path.is_file():
        return {}
    import yaml

    try:
        raw = yaml.safe_load(path.read_text(encoding="utf-8"))
    except yaml.YAMLError as err:
        # The error quotes the line, which can have the token.
        mark = getattr(err, "problem_mark", None)
        raise DeviceConfigError(f"{path.name}: not valid YAML" + (f", see line {mark.line + 1}" if mark else "")) from None
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise DeviceConfigError(f"{path.name}: expected entries such as `<name>: {{ gadget: <host> }}`")
    return raw


def load_device_config(path: Path | None = None) -> list[Device]:
    path = path or DEVICE_CONFIG_PATH
    return [_configured_device(name, entry, path.name) for name, entry in _read_config(path).items() if name != FRIDA_SECTION]


def _pem_of(where: str, key: str, value: str | None, folder: Path) -> str | None:
    if value is None:
        return None
    if "-----BEGIN" not in value:
        try:
            value = (folder / Path(value).expanduser()).read_text(encoding="utf-8")
        except (OSError, ValueError):
            # Without the value, which can be a key that lacks its first line.
            raise DeviceConfigError(f"{where}: '{key}' is neither PEM nor the path of a file that can be read") from None
    kinds = set(re.findall(r"-----BEGIN (?:\w+ )?(CERTIFICATE|PRIVATE KEY)-----", value))
    if kinds != {key.replace("-", " ").upper()}:
        raise DeviceConfigError(f"{where}: '{key}' must be only a {key.replace('-', ' ')} in PEM, or the path of one")
    return value.strip() + "\n"


def frida_credentials(path: Path | None = None) -> FridaCredentials:
    """The section `frida` of the file. The environment variables of Frida come first."""
    path = path or DEVICE_CONFIG_PATH
    where = f"{path.name}: section '{FRIDA_SECTION}'"
    section = _read_config(path).get(FRIDA_SECTION, {})
    if not isinstance(section, dict):
        raise DeviceConfigError(f"{where}: expected {', '.join(FRIDA_KEYS)}")
    for key, value in section.items():
        if key not in FRIDA_KEYS:
            raise DeviceConfigError(f"{where}: unknown key '{key}' (allowed: {', '.join(FRIDA_KEYS)})")
        if not isinstance(value, str) or not value.strip():
            raise DeviceConfigError(f"{where}: '{key}' must be text, put it in quotes")
    certificate, private_key = (_pem_of(where, key, section.get(key), path.parent) for key in ("certificate", "private-key"))
    certificate = _pem_of(f"${CERTIFICATE_VARIABLE}", "certificate", os.environ.get(CERTIFICATE_VARIABLE) or None, Path()) or certificate
    return FridaCredentials(os.environ.get(TOKEN_VARIABLE) or section.get("token"), certificate, private_key)
