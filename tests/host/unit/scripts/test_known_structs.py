from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

import pytest
import yaml

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "scripts"))

from sdk_tables_lib import _known_structs
from sdk_tables_lib._known_structs import field_type, fields_of, headers_of, known_structs, probe_source, render_known_structs, structs_of
from sdk_tables_lib._native_functions import Toolchain
from sdk_tables_lib._specifications import FUNCTIONS_DIR, PLATFORMS, STRUCTS

SPECIFICATION: dict[str, Any] = {
    "structs": {
        "struct timespec": {"headers": ["time.h"], "fields": ["tv_sec", "tv_nsec"]},
        "struct stat": {"headers": ["sys/stat.h"], "android": {"fields": ["st_mode", "st_mtim"]}, "ios": {"fields": ["st_mode", "st_mtimespec"]}},
        "struct iovec": {"headers": ["sys/uio.h"], "fields": [{"iov_base": {"slice": {"length": "iov_len"}}}, "iov_len"]},
        "struct sockaddr": {"headers": ["sys/socket.h"], "decoder": "sockaddr"},
    }
}
ARM64 = Toolchain("clang", ["--target=aarch64"], "SDK 1")
X64 = Toolchain("clang", ["--target=x86_64"], "SDK 1")
# The types, offsets and sizes clang reports, by struct and field.
LAYOUT = {
    "0": (16, [("__kernel_time_t", "long", 0), ("long", "long", 8)]),
    "1": (128, [("mode_t", "unsigned int", 16), ("struct timespec", "struct timespec", 88)]),
    "2": (16, [("void *", "void *", 0), ("size_t", "unsigned long", 8)]),
    "3": (16, []),
}


def nodes(shift: int = 0, layout: dict[str, Any] = LAYOUT) -> list[dict[str, Any]]:
    def constant(name: str, value: int) -> dict[str, Any]:
        return {"kind": "EnumDecl", "inner": [{"kind": "EnumConstantDecl", "name": f"frooky_constant_{name}", "inner": [{"kind": "ConstantExpr", "value": str(value)}]}]}

    found = [{"kind": "TypedefDecl", "name": "size_t", "type": {"qualType": "unsigned long"}}]
    for i, (size, fields) in layout.items():
        found.append(constant(f"size_{i}", size + (shift if i == "1" else 0)))
        for j, (c_type, desugared, offset) in enumerate(fields):
            found.append({"kind": "TypedefDecl", "name": f"frooky_field_{i}_{j}", "type": {"qualType": c_type, **({"desugaredQualType": desugared} if desugared != c_type else {})}})
            found.append(constant(f"offset_{i}_{j}", offset + (shift if i == "1" else 0)))
    return found


@pytest.fixture
def clang(monkeypatch):
    monkeypatch.setattr(_known_structs, "parse_source", lambda toolchain, _source, _title: nodes(8 if toolchain is X64 else 0))


def test_fields_of_takes_the_fields_of_the_platform_and_the_settings_of_a_field():
    structs = SPECIFICATION["structs"]
    assert fields_of(structs["struct stat"], "ios") == [("st_mode", {}), ("st_mtimespec", {})]
    assert fields_of(structs["struct iovec"], "android") == [("iov_base", {"slice": {"length": "iov_len"}}), ("iov_len", {})]
    assert fields_of(structs["struct sockaddr"], "android") == []


def test_probe_source_asks_for_the_type_and_offset_of_each_field_and_the_size_of_each_struct():
    source = probe_source(SPECIFICATION["structs"], "ios").splitlines()
    assert source[:4] == ["#include <time.h>", "#include <sys/stat.h>", "#include <sys/uio.h>", "#include <sys/socket.h>"]
    assert "enum { frooky_constant_size_1 = (sizeof(struct stat)) };" in source
    assert "typedef __typeof__(((struct stat *)0)->st_mtimespec) frooky_field_1_1;" in source
    assert "enum { frooky_constant_offset_1_1 = (__builtin_offsetof(struct stat, st_mtimespec)) };" in source
    assert "enum { frooky_constant_size_3 = (sizeof(struct sockaddr)) };" in source


@pytest.mark.parametrize(
    ("c_type", "expected"),
    [
        ("unsigned long", "unsigned long"),
        ("const char *", "const char *"),
        ("char *_Nullable", "char *"),
        ("char[65]", "char[65]"),
        ("struct timespec", "struct timespec"),
        ("struct stat[2]", "struct stat[2]"),
        ("struct unknown *", "struct unknown *"),
        ("void (*)(int)", "void *"),
        ("enum color", "int"),
    ],
)
def test_field_type_is_one_frooky_decodes(c_type: str, expected: str):
    assert field_type(c_type, SPECIFICATION["structs"]) == expected


@pytest.mark.parametrize("c_type", ["struct unknown", "struct sockaddr", "union value", "char[]", "int[2][2]", "__int128"])
def test_field_type_rejects_what_frooky_cant_decode(c_type: str):
    with pytest.raises(ValueError):
        field_type(c_type, SPECIFICATION["structs"])


def test_known_structs_have_the_layout_of_their_architecture(clang):
    arm64 = known_structs(SPECIFICATION, "android", ARM64)
    assert arm64["struct timespec"] == {"size": 16, "fields": [["long", "tv_sec", {"offset": 0}], ["long", "tv_nsec", {"offset": 8}]]}
    assert arm64["struct stat"] == {"size": 128, "fields": [["unsigned int", "st_mode", {"offset": 16}], ["struct timespec", "st_mtim", {"offset": 88}]]}
    assert arm64["struct iovec"]["fields"][0] == ["void *", "iov_base", {"slice": {"length": "iov_len"}, "offset": 0}]
    assert arm64["struct sockaddr"] == {"decoder": "sockaddr"}
    assert known_structs(SPECIFICATION, "android", X64)["struct stat"]["size"] == 136
    assert known_structs(SPECIFICATION, "ios", ARM64)["struct stat"]["fields"][1][1] == "st_mtimespec"


@pytest.mark.parametrize(
    ("struct", "message"),
    [
        ({"headers": ["a.h"], "fields": [{"tv_sec": {"direction": "out"}}, "tv_nsec"]}, "struct timespec.tv_sec: unknown settings ['direction']"),
        ({"headers": ["a.h"], "fields": [{"tv_sec": {"slice": {"length": "len"}}}, "tv_nsec"]}, "struct timespec.tv_sec: a slice of ['len'], which are no fields of this list"),
        ({"headers": ["a.h"], "ios": {"fields": ["tv_sec"]}}, "struct timespec: no fields for android"),
    ],
)
def test_known_structs_name_what_does_not_fit(clang, struct: dict[str, Any], message: str):
    with pytest.raises(SystemExit) as error:
        known_structs({"structs": SPECIFICATION["structs"] | {"struct timespec": struct}}, "android", ARM64)
    assert message in str(error.value)


def test_render_known_structs_writes_a_struct_once_if_all_architectures_lay_it_out_the_same(clang):
    rendered = render_known_structs({"arm64": known_structs(SPECIFICATION, "android", ARM64), "x64": known_structs(SPECIFICATION, "android", X64)})
    assert rendered.count("const STRUCT_TIMESPEC: KnownStruct = {") == 1
    assert 'const STRUCT_STAT_ARM64: KnownStruct = {\n  size: 128,\n  fields: [\n    ["unsigned int", "st_mode", { offset: 16 }],' in rendered
    assert "const STRUCT_STAT_X64: KnownStruct = {\n  size: 136," in rendered
    assert 'const STRUCT_SOCKADDR: KnownStruct = { decoder: "sockaddr" };' in rendered
    assert '  x64: { "struct timespec": STRUCT_TIMESPEC, "struct stat": STRUCT_STAT_X64, "struct iovec": STRUCT_IOVEC, "struct sockaddr": STRUCT_SOCKADDR },' in rendered


@pytest.mark.parametrize("platform", PLATFORMS)
def test_the_list_of_structs_has_fields_or_a_decoder_for_each_platform(platform: str):
    structs = yaml.safe_load((FUNCTIONS_DIR / STRUCTS[0]).read_text(encoding="utf-8"))["structs"]
    for name, struct in structs.items():
        assert any(headers_of(struct, other) for other in PLATFORMS), name
        if headers_of(struct, platform):
            assert ("decoder" in struct) != bool(fields_of(struct, platform)), name


def test_structs_of_leaves_out_the_structs_of_the_other_platform():
    specification = {"structs": SPECIFICATION["structs"] | {"struct sysinfo": {"android": {"headers": ["sys/sysinfo.h"], "fields": ["uptime"]}}}}
    assert "struct sysinfo" in structs_of(specification, "android")
    assert "struct sysinfo" not in structs_of(specification, "ios")
    assert "#include <sys/sysinfo.h>" not in probe_source(structs_of(specification, "ios"), "ios")


def test_field_type_shows_a_pointer_to_a_function_type_as_an_address():
    typedefs = {"__signalfn_t": "void (int)", "FILE": "struct __sFILE"}
    assert field_type("__signalfn_t *", SPECIFICATION["structs"], typedefs) == "void *"
    assert field_type("FILE *", SPECIFICATION["structs"], typedefs) == "FILE *"


def test_field_type_resolves_the_typedef_of_the_elements_of_an_array():
    assert field_type("__kernel_ulong_t[3]", SPECIFICATION["structs"], {"__kernel_ulong_t": "unsigned long"}) == "unsigned long[3]"
    with pytest.raises(ValueError):
        field_type("__kernel_ulong_t[3]", SPECIFICATION["structs"], {})
