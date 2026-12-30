from __future__ import annotations

import json
import shutil
from pathlib import Path

import pytest
import yaml
from sdk_tables_lib import _c_enums
from sdk_tables_lib._c_enums import enum_constants, enumerators, option_sets, plain_enums, without_wrong_names
from sdk_tables_lib._native_functions import REPOSITORY, Toolchain
from sdk_tables_lib._specifications import ENUMS, FUNCTIONS_DIR

MACROS = """
#define NS_ENUM(type, name) enum name : type name; enum name : type
#define NS_OPTIONS(type, name) enum name : type name; enum name : type
#define API_AVAILABLE(...)
#define NS_SWIFT_NAME(name)
typedef long NSInteger;
typedef unsigned long NSUInteger;
"""

POLICY = """
#import <Auth/Defines.h>
typedef NS_ENUM(NSInteger, LAPolicy)
{
    // A comment, with a comma
    LAPolicyBiometrics API_AVAILABLE(ios(8.0), macos(10.12.2)) = kBiometrics,
    LAPolicyOwner NS_SWIFT_NAME(owner) /* , */ = LAPolicyBiometrics + 1,
#if TARGET_OS_OSX
    LAPolicyWatch = 3,
#endif
    LAPolicyLast
} API_AVAILABLE(ios(8.0));
typedef NS_ENUM(NSInteger, Forward);
typedef NS_OPTIONS(NSUInteger, AuthOptions) {
    AuthOptionNone = 0,
    AuthOptionFast = 1 << 0, AuthOptionAll = ~0UL
};
"""


# As in CommonCrypto and other old headers.
PLAIN = """
typedef unsigned int uint32_t;
enum {
    kCCAlgorithmAES128 = 0, /* Deprecated, name phased out due to ambiguity with key size */
    kCCAlgorithmAES = 0,
    kCCAlgorithmDES
};
typedef uint32_t CCAlgorithm;

enum { ccNoPadding = 0, ccPKCS7Padding = 1 };   /*!
    What the type is for.
*/
typedef uint32_t CCPadding;

enum { kCCKeySizeAES128 = 16 };
enum { kUTTypeOne };
typedef uint32_t CCUnrelated;

typedef uint32_t CCReversed;
enum { kCCReversedOne };

typedef enum { kABOne = -1, kABTwo } ABError;
typedef enum CTTag : unsigned char { kCTOne, kCTTwo } NS_SWIFT_NAME(Scope) CTScope API_AVAILABLE(ios(8.0), macos(10.12));
typedef enum { kABFast = 1, kABSafe = 2 } ABOptions;
typedef enum { kModeOne } Mode;
typedef enum { P_ALL } idtype_t;
"""


def find_clang() -> str | None:
    ndk = sorted(Path("/opt/android-sdk/ndk").glob("*/toolchains/llvm/prebuilt/*/bin/clang"))
    return shutil.which("clang") or (str(ndk[-1]) if ndk else None)


def test_enumerators_reads_the_names_of_the_constants_of_each_enum() -> None:
    assert enumerators(POLICY) == {
        "LAPolicy": ["LAPolicyBiometrics", "LAPolicyOwner", "LAPolicyWatch", "LAPolicyLast"],
        "AuthOptions": ["AuthOptionNone", "AuthOptionFast", "AuthOptionAll"],
    }


def test_plain_enums_takes_the_type_that_an_enum_names_or_that_directly_follows_it() -> None:
    enums = plain_enums(PLAIN)

    assert {name: enum.c_type for name, enum in enums.items()} == {
        "ABError": "int",
        "CTScope": "unsigned char",
        "ABOptions": "unsigned int",
        "CCAlgorithm": "uint32_t",
        "CCPadding": "uint32_t",
    }
    assert enums["CCPadding"].constants == ["ccNoPadding", "ccPKCS7Padding"]
    assert option_sets([PLAIN]) == {"ABOptions"}


@pytest.mark.parametrize(
    ("header", "types"),
    [
        ("enum { kCCSuccess = 0, kCCParamError = -4300 }; typedef int32_t CCStatus; typedef int32_t CCCryptorStatus;", ["CCStatus", "CCCryptorStatus"]),
        ("enum { kDNSServiceErr_NoError = 0, kDNSServiceErr_Unknown = -65537 }; typedef uint32_t DNSServiceFlags; typedef int32_t DNSServiceErrorType;", ["DNSServiceErrorType"]),
        ("enum { kSFNTLookupSimpleArray = 0 }; typedef UInt16 SFNTLookupOffset; typedef UInt32 SFNTLookupKind;", []),
        ("enum { kIOConnectMethodVarOutputSize = -3 }; typedef unsigned int IODeviceNumber;", []),
        ("enum { TWRequestMethodGET }; typedef SLRequestMethod TWRequestMethod;", []),
        ("enum { kUTTypeOne }; typedef uint32_t CCUnrelated;", []),
    ],
)
def test_plain_enums_only_takes_the_type_after_an_enum_whose_name_fits(header: str, types: list[str]) -> None:
    assert list(plain_enums(header)) == types


def test_plain_enums_puts_a_deprecated_name_behind_the_current_one() -> None:
    assert plain_enums(PLAIN)["CCAlgorithm"].constants == ["kCCAlgorithmAES", "kCCAlgorithmDES", "kCCAlgorithmAES128"]


def test_plain_enums_leaves_out_the_enums_of_apples_macros() -> None:
    assert plain_enums(MACROS + POLICY) == {}


def test_imported_types_has_the_c_type_of_a_plain_enum(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.syspath_prepend(str(Path(_c_enums.__file__).parent))
    from generate_ios_sdk_tables import imported_types

    found, _ = imported_types([PLAIN])

    assert found["CCAlgorithm"] == "uint32"
    assert found["ABError"] == "int32"
    assert found["CTScope"] == "uint8"


def test_enum_changes_lists_what_an_existing_hook_file_would_notice(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.syspath_prepend(str(Path(_c_enums.__file__).parent))
    from generate_ios_sdk_tables import enum_changes, render_enums

    old = {"Access": {"TouchID": 2, "Passcode": 16}, "Mode": {"A": 0, "B": 1}, "Old": {"OldA": 0}, "Same": {"S": 1}}
    new = {"Access": {"Biometry": 2, "TouchID": 2}, "Mode": {"A": 0, "B": 5, "C": 6}, "Same": {"S": 1, "T": 2}, "New": {"N": 0}}

    assert enum_changes(old, new) == [
        "Access: 16 is shown as a number instead of Passcode",
        "Access: 2 is shown as Biometry instead of TouchID",
        "Mode: B is 5 instead of 1",
        "Old is gone",
    ]
    assert enum_changes(new, new) == []
    table = json.loads(render_enums({"B": {"Z": {"ZA": -1}}, "C": {"A": {"AB": 3}}}, {"Z", "WithoutValues"}, "test"))
    assert table["enums"] == {"A": {"AB": 3}, "Z": {"ZA": -1}}
    assert table["options"] == ["Z"]


def test_without_wrong_names_leaves_out_what_the_list_names() -> None:
    specification = {"ambiguous": ["ABCommandIDType"], "misleading": {"Error": ["UnknownError"]}}
    commands = {"ABClusterOnOffCommandOffID": 0, "ABCommandIDTypeClusterOnOffCommandOffID": 0, "ABClusterGroupsCommandAddID": 1, "ABClusterDoorLockCommandLockID": 1, "ABClusterDoorLockCommandUnlockID": 2}

    assert list(without_wrong_names("ABCommandIDType", commands, specification)) == ["ABClusterOnOffCommandOffID", "ABCommandIDTypeClusterOnOffCommandOffID", "ABClusterDoorLockCommandUnlockID"]
    assert without_wrong_names("Error", {"UnknownError": 0, "NoError": 0}, specification) == {"NoError": 0}
    assert without_wrong_names("Renamed", {"New": 0, "Old": 0}, specification) == {"New": 0, "Old": 0}


def test_the_table_of_enums_has_no_constant_that_the_list_leaves_out() -> None:
    specification = yaml.safe_load((FUNCTIONS_DIR / ENUMS).read_text(encoding="utf-8"))
    enums = json.loads((REPOSITORY / "frooky" / "ios-enums.json").read_text(encoding="utf-8"))["enums"]

    assert {name: without_wrong_names(name, constants, specification) for name, constants in enums.items()} == enums


def test_a_list_of_enums_that_does_not_fit_the_sdk_is_rejected(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.syspath_prepend(str(Path(_c_enums.__file__).parent))
    from generate_ios_sdk_tables import without_listed_constants

    with pytest.raises(SystemExit, match="doesn't have Gone, Old of Error"):
        without_listed_constants({"A": {"Error": {"NoError": 0}}}, {"ambiguous": ["Gone"], "misleading": {"Error": ["Old"]}})
    assert without_listed_constants({"A": {"Mode": {"X": 0, "Y": 0}, "Error": {"NoError": 0}}}, {"ambiguous": ["Mode"], "misleading": {}}) == {"A": {"Error": {"NoError": 0}}}


def test_newly_shared_values_are_those_that_nobody_has_compared(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.syspath_prepend(str(Path(_c_enums.__file__).parent))
    from generate_ios_sdk_tables import newly_shared_values

    old = {"Mode": {"A": 0, "B": 0, "C": 1}}
    assert newly_shared_values(old, old) == []
    assert newly_shared_values(old, {"Mode": {"A": 0, "B": 0, "C": 1, "D": 1}, "New": {"X": 2, "Y": 2}}) == ["Mode: C and D are 1", "New: X and Y are 2"]


def test_enum_constants_compiles_a_framework_once_if_only_constants_of_other_platforms_are_missing(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    folder = tmp_path / "System/Library/Frameworks/Auth.framework/Headers"
    folder.mkdir(parents=True)
    (folder / "Auth.h").write_text("")
    for i in range(20):
        (folder / f"Part{i}.h").write_text(f"typedef NS_ENUM(NSInteger, Part{i}) {{ Part{i}One, Part{i}MacOnly }};")
    calls = []

    def compile_constants(_toolchain: object, includes: list[str], names: list[str], _args: list[str]) -> dict[str, int]:
        calls.append(includes)
        return {name: 0 for name in names if not name.endswith("MacOnly")}

    monkeypatch.setattr(_c_enums, "compile_constants", compile_constants)
    found, without_values = enum_constants(tmp_path, sorted(folder.glob("*.h")), Toolchain("", [], ""))

    assert len(found["Auth"]) == 20
    assert without_values == {}
    assert len(calls) == 1


def test_option_sets_are_the_enums_whose_constants_can_be_combined() -> None:
    assert option_sets([POLICY, "// NS_OPTIONS(long, Comment)\ntypedef CF_OPTIONS(CFOptionFlags, SecFlags) {"]) == {"AuthOptions", "SecFlags"}


@pytest.mark.skipif(find_clang() is None, reason="needs clang")
def test_enum_constants_takes_the_values_from_clang(tmp_path: Path) -> None:
    files = {
        "System/Library/Frameworks/Auth.framework/Headers/Auth.h": "#import <Auth/Policy.h>\n",
        "System/Library/Frameworks/Auth.framework/Headers/Defines.h": MACROS + "#define kBiometrics 1\n",
        "System/Library/Frameworks/Auth.framework/Headers/Policy.h": POLICY,
        "System/Library/Frameworks/Auth.framework/Headers/Extra.h": "#import <Auth/Defines.h>\ntypedef NS_ENUM(NSInteger, Extra) { ExtraOne = 'a' };\n",
        "System/Library/Frameworks/Auth.framework/Headers/Broken.h": "#import <Auth/Missing.h>\ntypedef NS_ENUM(NSInteger, Broken) { BrokenOne };\n",
        "usr/include/CommonCrypto/CommonCrypto.h": MACROS + PLAIN,
        "usr/include/sys/mode.h": MACROS + "typedef NS_ENUM(NSInteger, Mode) { ModeA = -2, ModeB };\n",
    }
    for name, text in files.items():
        (tmp_path / name).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / name).write_text(text)
    toolchain = Toolchain(str(find_clang()), ["-target", "arm64-apple-ios17.0-simulator", "-isysroot", str(tmp_path)], "test")

    found, without_values = enum_constants(tmp_path, sorted(tmp_path.rglob("*.h")), toolchain)

    assert found == {
        "Auth": {
            "AuthOptions": {"AuthOptionNone": 0, "AuthOptionFast": 1, "AuthOptionAll": -1},
            "Extra": {"ExtraOne": 97},
            "LAPolicy": {"LAPolicyBiometrics": 1, "LAPolicyOwner": 2, "LAPolicyLast": 3},
        },
        "CommonCrypto/CommonCrypto.h": {
            "ABError": {"kABOne": -1, "kABTwo": 0},
            "ABOptions": {"kABFast": 1, "kABSafe": 2},
            "CCAlgorithm": {"kCCAlgorithmAES": 0, "kCCAlgorithmDES": 1, "kCCAlgorithmAES128": 0},
            "CCPadding": {"ccNoPadding": 0, "ccPKCS7Padding": 1},
            "CTScope": {"kCTOne": 0, "kCTTwo": 1},
        },
        "sys/mode.h": {"Mode": {"ModeA": -2, "ModeB": -1}},
    }
    assert without_values == {"Auth": ["Broken"]}
