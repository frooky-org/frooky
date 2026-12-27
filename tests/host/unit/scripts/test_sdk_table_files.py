from __future__ import annotations

import re
from pathlib import Path

import generate_android_sdk_tables as android
import generate_ios_sdk_tables as ios
import pytest
from sdk_tables_lib import _known_structs, _native_functions, _system_constants

OUTPUTS = [value for module in (android, ios) for name, value in vars(module).items() if name.endswith("OUTPUT")]
IMPORT = re.compile(r'from "(\.[^"]+)"')
TEMPLATES = [
    (_native_functions.HEADER, [android.OUTPUT, ios.KNOWN_FUNCTIONS_OUTPUT]),
    (_known_structs.HEADER, [android.KNOWN_STRUCTS_OUTPUT, ios.KNOWN_STRUCTS_OUTPUT]),
    (_system_constants.HEADER, [android.SYSTEM_CONSTANTS_OUTPUT, ios.SYSTEM_CONSTANTS_OUTPUT]),
]


@pytest.mark.parametrize("output", OUTPUTS, ids=lambda output: output.name)
def test_a_generator_writes_a_table_that_exists(output: Path) -> None:
    assert output.is_file()


@pytest.mark.parametrize(("output", "template"), [(output, template) for template, outputs in TEMPLATES for output in outputs], ids=lambda value: value.name if isinstance(value, Path) else "")
def test_the_imports_of_a_table_exist(output: Path, template: str) -> None:
    [imported] = IMPORT.findall(template)
    assert (output.parent / f"{imported}.ts").is_file()
