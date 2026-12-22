from __future__ import annotations

import sys
from pathlib import Path

import pytest
import yaml

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "scripts"))

from sdk_tables_lib import _system_constants
from sdk_tables_lib._native_functions import Declarations, Toolchain
from sdk_tables_lib._specifications import FUNCTIONS_DIR, PLATFORMS, SYSTEM_CONSTANTS
from sdk_tables_lib._system_constants import errno_names, preset_names, preset_values, render_system_constants, system_constants

SPECIFICATION = {
    "presets": {
        "openFlags": {"headers": ["fcntl.h"], "enumMask": "O_ACCMODE", "enumConstants": ["O_RDONLY", "O_WRONLY"], "android": {"constants": ["O_CREAT", "O_DIRECTORY"]}, "ios": {"constants": ["O_CREAT"]}},
        "socketType": {"headers": ["sys/socket.h"], "enumMask": 0xF, "enumConstants": ["SOCK_STREAM"], "constants": []},
        "mmapProt": {"headers": ["sys/mman.h"], "constants": ["PROT_NONE", "PROT_READ"]},
    },
    "errno": {"headers": ["errno.h"], "android": {"names": [["EPERM", "EAGAIN"], ["EWOULDBLOCK"]]}, "ios": {"names": [["EPERM"]]}},
}
VALUES = {"O_ACCMODE": 3, "O_RDONLY": 0, "O_WRONLY": 1, "O_CREAT": 0x40, "SOCK_STREAM": 1, "PROT_NONE": 0, "PROT_READ": 1, "EPERM": 1, "EAGAIN": 11, "EWOULDBLOCK": 11}
ARM64 = Toolchain("clang", ["--target=aarch64"], "SDK 1")
X64 = Toolchain("clang", ["--target=x86_64"], "SDK 1")


@pytest.fixture
def headers(monkeypatch):
    def parse(toolchain: Toolchain, _headers: list[str], constants: list[str], _includes: list[Path], _defines: list[str]) -> Declarations:
        values = VALUES | {"O_DIRECTORY": 0x10000 if toolchain is X64 else 0x4000}
        return Declarations(constants={name: values[name] for name in constants if name in values})

    monkeypatch.setattr(_system_constants, "parse_headers", parse)


def test_preset_names_has_the_constants_and_a_mask_given_by_name():
    assert preset_names({"enumMask": "O_ACCMODE", "enumConstants": ["O_RDONLY"], "constants": ["O_CREAT"]}) == ["O_CREAT", "O_RDONLY", "O_ACCMODE"]
    assert preset_names({"enumMask": 0xF, "constants": []}) == []


def test_preset_values_keeps_the_order_of_the_list_and_a_mask_given_as_a_number():
    assert preset_values({"enumMask": 0xF, "enumConstants": ["SOCK_STREAM"], "constants": []}, VALUES) == {"enumMask": 15, "enumConstants": {"SOCK_STREAM": 1}, "constants": {}}
    assert list(preset_values({"constants": ["PROT_READ", "PROT_NONE"]}, VALUES)["constants"]) == ["PROT_READ", "PROT_NONE"]


def test_errno_names_shows_the_first_name_of_a_number():
    assert errno_names(["EPERM", "EAGAIN", "EWOULDBLOCK"], VALUES) == {1: "EPERM", 11: "EAGAIN"}


def test_system_constants_takes_the_lists_of_its_platform_and_the_values_of_its_architecture(headers):
    arm64 = system_constants(SPECIFICATION, "android", ARM64)
    assert arm64["presets"]["openFlags"] == {"enumMask": 3, "enumConstants": {"O_RDONLY": 0, "O_WRONLY": 1}, "constants": {"O_CREAT": 0x40, "O_DIRECTORY": 0x4000}}
    assert arm64["errnoNames"] == {1: "EPERM", 11: "EAGAIN"}
    assert system_constants(SPECIFICATION, "android", X64)["presets"]["openFlags"]["constants"]["O_DIRECTORY"] == 0x10000
    ios = system_constants(SPECIFICATION, "ios", ARM64)
    assert ios["presets"]["openFlags"]["constants"] == {"O_CREAT": 0x40}
    assert ios["errnoNames"] == {1: "EPERM"}


def test_system_constants_names_a_constant_that_the_headers_lack(headers):
    specification = SPECIFICATION | {"presets": {"mmapProt": {"headers": ["sys/mman.h"], "constants": ["PROT_NONE", "PROT_MTE"]}}}
    with pytest.raises(SystemExit, match=r"doesn't fit SDK 1:\nmmapProt: PROT_MTE have no integer value"):
        system_constants(specification, "android", ARM64)


def test_render_writes_a_value_once_that_all_architectures_share(headers):
    rendered = render_system_constants("LINUX_CONSTANTS", {"arm64": system_constants(SPECIFICATION, "android", ARM64), "x64": system_constants(SPECIFICATION, "android", X64)})
    assert rendered.splitlines() == [
        "const OPEN_FLAGS_ARM64 = { enumMask: 0x3, enumConstants: { O_RDONLY: 0x0, O_WRONLY: 0x1 }, constants: { O_CREAT: 0x40, O_DIRECTORY: 0x4000 } };",
        "const SOCKET_TYPE = { enumMask: 0xf, enumConstants: { SOCK_STREAM: 0x1 }, constants: {} };",
        "const MMAP_PROT = { constants: { PROT_NONE: 0x0, PROT_READ: 0x1 } };",
        'const ERRNO_NAMES = { 1: "EPERM", 11: "EAGAIN" };',
        "const OPEN_FLAGS_X64 = { enumMask: 0x3, enumConstants: { O_RDONLY: 0x0, O_WRONLY: 0x1 }, constants: { O_CREAT: 0x40, O_DIRECTORY: 0x10000 } };",
        "",
        "export const LINUX_CONSTANTS: Record<string, SystemConstants> = {",
        "  arm64: { presets: { openFlags: OPEN_FLAGS_ARM64, socketType: SOCKET_TYPE, mmapProt: MMAP_PROT }, errnoNames: ERRNO_NAMES },",
        "  x64: { presets: { openFlags: OPEN_FLAGS_X64, socketType: SOCKET_TYPE, mmapProt: MMAP_PROT }, errnoNames: ERRNO_NAMES },",
        "};",
    ]


@pytest.mark.parametrize("platform", PLATFORMS)
def test_the_list_of_the_repository_has_every_preset_and_the_errno_names_for_each_platform(platform):
    specification = yaml.safe_load((FUNCTIONS_DIR / SYSTEM_CONSTANTS[0]).read_text(encoding="utf-8"))
    assert set(specification["presets"]) == {"openFlags", "mmapProt", "mmapFlags", "dlopenFlags", "socketDomain", "socketType"}
    for name, preset in specification["presets"].items():
        assert "constants" in preset | preset.get(platform, {}), name
    names = [name for row in specification["errno"][platform]["names"] for name in row]
    assert len(names) == len(set(names)) > 60
