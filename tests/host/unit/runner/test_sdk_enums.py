from __future__ import annotations

import copy
import json
import re
import shutil
import subprocess
from pathlib import Path
from typing import Any

import pytest

from frooky.runner.config import load_hook_config, parse_hook_config, validate_hook_config
from frooky.runner.sdk_enums import _constant_name, _flag_names, enum_of_type, find_enum, name_enums_in_events, resolve_enums
from frooky.runner.set_values import mark_large_integers

REPOSITORY = Path(__file__).parents[4]
IOS_EXAMPLES = sorted((REPOSITORY / "docs" / "examples" / "ios").rglob("*.yaml"))
BIOMETRICS = "LAPolicyDeviceOwnerAuthenticationWithBiometrics"
CACHE_POLICY = "NSURLRequestReloadIgnoringLocalCacheData"


def config_of(collection: dict[str, str], *hooks: Any) -> dict[str, Any]:
    return {"hookCollections": [{**collection, "hooks": list(hooks)}]}


NATIVE = config_of(
    {"module": "Security"},
    "open",
    ["close", {"maxLength": 3}],
    {"symbol": "f", "params": ["int", ["int", "x"], ["long", {"decoder": {"constant": {"enum": "LAPolicy"}}}]], "returns": ["int", {"decoder": {"bitmask": {"enum": "NSDataWritingOptions"}}}]},
    {"offset": 16, "params": [{"type": "long", "name": "p", "settings": {"decoder": {"constant": {"enum": "URLRequest.CachePolicy"}}}}, {"type": "int"}], "returns": "int"},
    {"symbol": "h", "params": [["LAPolicy", "p"], "SecAccessControlCreateFlags"], "returns": ["LAPolicy", {"errno": True}]},
    {"symbol": "g", "params": [["int", {"decoder": {"bitmask": "openFlags"}}], ["int", {"decoder": {"constant": {"enum": 1}}}]]},
)
OBJC = config_of(
    {"objcClass": "LAContext"},
    {"method": "-f:", "params": [["LAPolicy", "policy", {"decoder": "constant", "argFilter": {"min": 1}}]], "returns": {"decoder": {"constant": {"enum": "LAPolicy"}}}},
    {"method": "-g:", "returns": {"settings": {"decoder": {"constant": {"enum": "LAPolicy"}}}}},
)
SWIFT = config_of({"swiftType": "Foundation.Data"}, {"method": "f", "params": ["TextAlignment", "LAPolicy", {"type": "Data.ReadingOptions", "settings": {"maxItems": 1}}, ["Data.WritingOptions?", {"decoder": "bitmask"}], ["Foundation.URLRequest.CachePolicy", {"decoder": "constant"}]], "returns": {"maxLength": 3}})
JAVA = config_of({"javaClass": "a.B"}, {"method": "f", "params": [["int", {"decoder": "constant"}]], "returns": {"decoder": {"bitmask": {"names": "FLAG_*"}}}}, {"method": "g", "params": [["int", {"decoder": {"bitmask": {"names": ["FLAG_*", "GET_META_DATA"]}}}]]})


def test_find_enum_takes_a_name_in_c_and_in_swift() -> None:
    assert find_enum("LAPolicy") == "LAPolicy"
    assert {find_enum(name) for name in ("URLRequest.CachePolicy", "NSURLRequestCachePolicy", "Foundation.URLRequest.CachePolicy")} == {"NSURLRequestCachePolicy"}
    assert find_enum("UIView.AnimationCurve") == "UIViewAnimationCurve"
    assert find_enum("ComparisonResult") == "NSComparisonResult"
    assert [find_enum(name) for name in ("LAPolic", "Policy", "Missing.Enum", "NSInteger", "")] == [None] * 5


def test_enum_of_type_leaves_out_names_that_a_type_of_the_app_or_of_swiftui_can_have() -> None:
    assert enum_of_type("LAPolicy") == "LAPolicy"
    assert enum_of_type("NSTextAlignment") == "NSTextAlignment"
    assert enum_of_type("Data.WritingOptions?") == "NSDataWritingOptions"
    assert enum_of_type("UIView.AnimationCurve") == "UIViewAnimationCurve"
    assert [enum_of_type(name) for name in ("TextAlignment", "SwiftUI.TextAlignment", "NSString *", "[LAPolicy]", "NSInteger")] == [None] * 5
    swift_types = re.findall(r'"([^"]+)"', (REPOSITORY / "frooky/agent/src/ios/swift/frozenSwiftTypes.generated.ts").read_text().split("= {")[1])
    assert [name for name in swift_types if enum_of_type(name)] == []


def test_resolve_enums_names_the_values_of_apples_types_by_default() -> None:
    params = ["LAPolicy", ["LAPolicy", "policy"], ["Data.WritingOptions", "options", {"maxItems": 3}], {"type": "LAPolicy", "name": "p"}]
    others = ["TextAlignment", ["NSInteger", "x"], ["LAPolicy", {"decoder": "hex"}]]
    config = resolve_enums(config_of({"swiftType": "A"}, {"method": "f", "params": [*params, *others]}))

    resolved = config["hookCollections"][0]["hooks"][0]["params"]
    assert [param[:-1] for param in resolved[:3]] == [["LAPolicy"], ["LAPolicy", "policy"], ["Data.WritingOptions", "options"]]
    assert resolved[0][1]["decoder"]["constant"][BIOMETRICS] == 1
    assert resolved[2][2]["maxItems"] == 3
    assert resolved[2][2]["decoder"]["bitmask"]["NSDataWritingAtomic"] == 1
    assert resolved[3] == {"type": "LAPolicy", "name": "p", "settings": {"decoder": resolved[0][1]["decoder"]}}
    assert resolved[4:] == others
    validate_hook_config(config)


@pytest.mark.parametrize("function", [{"symbol": "f"}, {"offset": 16}])
def test_resolve_enums_names_the_params_and_the_return_value_of_native_hooks(function: dict[str, Any]) -> None:
    hook = {**function, "params": ["int", ["SecAccessControlCreateFlags", "flags"]], "returns": "CFComparisonResult"}
    [resolved] = resolve_enums(config_of({"module": "Security"}, copy.deepcopy(hook)))["hookCollections"][0]["hooks"]
    assert resolved["params"][0] == "int"
    assert resolved["params"][1][2]["decoder"]["bitmask"]["kSecAccessControlDevicePasscode"] == 16
    assert resolved["returns"][1]["decoder"]["constant"]["kCFCompareLessThan"] == -1


def test_resolve_enums_names_the_plain_c_enums_of_commoncrypto() -> None:
    hook = {"symbol": "CCCrypt", "params": [["CCOperation", "op"], ["CCAlgorithm", "alg"], ["CCOptions", "options"]], "returns": "CCCryptorStatus"}
    [resolved] = resolve_enums(config_of({"module": "libcommonCrypto.dylib"}, copy.deepcopy(hook)))["hookCollections"][0]["hooks"]

    operation, algorithm, options = [param[2]["decoder"] for param in resolved["params"]]
    assert operation == {"constant": {"kCCEncrypt": 0, "kCCDecrypt": 1}}
    assert next(iter(algorithm["constant"])) == "kCCAlgorithmAES"
    assert options == {"bitmask": {"kCCOptionPKCS7Padding": 1, "kCCOptionECBMode": 2}}
    assert resolved["returns"][1]["decoder"]["constant"]["kCCParamError"] == -4300


def test_resolve_enums_leaves_a_type_that_the_hook_file_says_something_about() -> None:
    policy = [["LAPolicy", "policy"]]
    for types in ({"LAPolicy": "int"}, {"LAPolicy": {"decoder": "hex"}}):
        for config in (
            config_of({"module": "libapp.so"}, {"symbol": "f", "params": policy, "returns": "LAPolicy"}),
            config_of({"objcClass": "LAContext"}, {"method": "-canEvaluatePolicy:", "params": policy}),
            config_of({"swiftType": "A"}, {"method": "f", "params": policy}),
        ):
            assert resolve_enums({"types": types, **copy.deepcopy(config)}) == {"types": types, **config}


def test_resolve_enums_finds_an_entry_for_the_type_in_another_spelling() -> None:
    types = {"LAPolicy": {"decoder": "hex"}, "NSURLRequestCachePolicy": {"decoder": "hex"}}
    config = config_of({"swiftType": "A"}, {"method": "f", "params": [["LAPolicy?", "policy"], "URLRequest.CachePolicy"]})
    assert resolve_enums({"types": types, **copy.deepcopy(config)}) == {"types": types, **config}


def test_resolve_enums_keeps_the_constants_of_a_java_class_in_types() -> None:
    types = {"com.example.Config": {"decoder": {"fields": [["mode", {"decoder": "constant"}]]}}, "java.lang.Integer": {"decoder": "bitmask"}}
    assert resolve_enums({"types": copy.deepcopy(types), **copy.deepcopy(JAVA)}) == {"types": types, **JAVA}


def test_resolve_enums_replaces_an_enum_by_its_constants_in_every_form() -> None:
    native = resolve_enums(copy.deepcopy(NATIVE))["hookCollections"][0]["hooks"]
    assert native[2]["params"][2][1]["decoder"]["constant"][BIOMETRICS] == 1
    assert native[2]["returns"][1]["decoder"]["bitmask"]["NSDataWritingAtomic"] == 1
    assert native[3]["params"][0]["settings"]["decoder"]["constant"][CACHE_POLICY] == 1
    assert native[5] == NATIVE["hookCollections"][0]["hooks"][5]

    objc = resolve_enums(copy.deepcopy(OBJC))["hookCollections"][0]["hooks"]
    assert objc[0]["params"][0][2]["argFilter"] == {"min": 1}
    for settings in (objc[0]["params"][0][2], objc[0]["returns"], objc[1]["returns"]["settings"]):
        assert settings["decoder"]["constant"][BIOMETRICS] == 1

    swift = resolve_enums(copy.deepcopy(SWIFT))["hookCollections"][0]["hooks"][0]["params"]
    assert swift[3][1]["decoder"]["bitmask"]["NSDataWritingAtomic"] == 1
    assert swift[4][1]["decoder"]["constant"][CACHE_POLICY] == 1


STRUCTS: dict[str, Any] = {
    "types": {
        "Policy": ["NSInteger", {"decoder": {"constant": {"enum": "LAPolicy"}}}],
        "struct reply": {"fields": [["NSInteger", "policy"]], "decoder": {"fields": ["policy", ["policy", "name", {"decoder": {"constant": {"enum": "LAPolicy"}}}]]}},
        "struct request": {"fields": [["NSInteger", "policy", {"decoder": {"constant": {"enum": "LAPolicy"}}}], {"type": "NSUInteger", "name": "options", "settings": {"decoder": {"bitmask": {"enum": "NSDataWritingOptions"}}}}, ["int", "plain"]]},
        "Id": "int",
    },
    **config_of({"module": "libapp.so"}, {"symbol": "f", "params": [["struct request *", "request"]]}),
}


CALL = config_of({"objcClass": "A"}, {"method": "-f:", "params": [["id", "request", {"decoder": {"fields": "_token", "call": ["URL", ["cachePolicy", {"decoder": {"constant": {"enum": "LAPolicy"}}}]]}}]]})


LARGE = config_of({"module": "Photos"}, {"symbol": "f", "params": ["PHAssetCollectionSubtype", ["PDFAreaOfInterest", "area"], ["long", {"decoder": {"constant": {"enum": "PHCollectionListSubtype"}}}]], "returns": "MTLStages"})


def test_resolve_enums_replaces_an_enum_in_what_a_called_method_returns() -> None:
    resolved = resolve_enums(copy.deepcopy(CALL))["hookCollections"][0]["hooks"][0]["params"][0][2]["decoder"]
    assert resolved["fields"] == "_token"
    assert resolved["call"][0] == "URL"
    assert resolved["call"][1][1]["decoder"]["constant"][BIOMETRICS] == 1


def test_resolve_enums_replaces_an_enum_in_the_fields_of_a_struct() -> None:
    fields = resolve_enums(copy.deepcopy(STRUCTS))["types"]["struct request"]["fields"]
    assert fields[0][2]["decoder"]["constant"][BIOMETRICS] == 1
    assert fields[1]["settings"]["decoder"]["bitmask"]["NSDataWritingAtomic"] == 1
    assert fields[2] == ["int", "plain"]


def test_resolve_enums_replaces_an_enum_in_the_settings_of_a_type_and_of_a_shown_field() -> None:
    types = resolve_enums(copy.deepcopy(STRUCTS))["types"]
    assert types["Policy"][1]["decoder"]["constant"][BIOMETRICS] == 1
    assert types["struct reply"]["decoder"]["fields"][1][2]["decoder"]["constant"][BIOMETRICS] == 1


def test_an_unknown_enum_in_a_field_of_a_struct_is_rejected() -> None:
    config = copy.deepcopy(STRUCTS)
    config["types"]["struct request"]["fields"][0][2]["decoder"]["constant"]["enum"] = "LAPolicies"
    with pytest.raises(ValueError, match=re.escape("types.struct request.policy: frooky doesn't know the enum 'LAPolicies'")):
        resolve_enums(config)


def test_resolve_enums_keeps_java_hooks() -> None:
    assert resolve_enums(copy.deepcopy(JAVA)) == JAVA


@pytest.mark.parametrize("config", [NATIVE, OBJC, SWIFT, JAVA, STRUCTS])
def test_the_hook_files_of_these_tests_are_valid(config: dict[str, Any]) -> None:
    validate_hook_config(config)


@pytest.mark.parametrize(
    ("param", "message"),
    [
        ("[NSInteger, policy, { decoder: constant }]", "'NSInteger' is no enum of Apple's, so 'constant' needs the enum, e.g. { constant: { enum: LAPolicy } }"),
        ("[NSInteger, policy, { decoder: { constant: { enum: LAPolicies } } }]", "frooky doesn't know the enum 'LAPolicies'. Write its names and values instead"),
    ],
)
def test_a_hook_file_with_an_unknown_enum_is_rejected(tmp_path: Path, param: str, message: str) -> None:
    path = tmp_path / "hooks.yaml"
    path.write_text(f'hookCollections: [{{ objcClass: LAContext, hooks: [{{ method: "-f:", params: [{param}] }}] }}]')
    with pytest.raises(ValueError) as error:
        load_hook_config(path)
    assert f"Invalid hook file hooks.yaml: hookCollections[0].hooks[0].params[0]: {message}" in str(error.value)


@pytest.mark.skipif(shutil.which("node") is None, reason="needs Node.js")
def test_the_build_of_a_standalone_agent_replaces_enums_like_the_host() -> None:
    own = {"types": {"LAPolicy": "int"}}
    spelled = {"types": {"LAPolicy": {"decoder": "hex"}, "NSURLRequestCachePolicy": {"decoder": "hex"}, "java.lang.Integer": {"decoder": "constant"}}}
    configs = [NATIVE, {**NATIVE, **own}, {**SWIFT, **spelled}, {**JAVA, **spelled}, STRUCTS, CALL, LARGE, OBJC, {**OBJC, **own}, SWIFT, {**SWIFT, **own}, JAVA, *(parse_hook_config(path) for path in IOS_EXAMPLES)]
    script = f"""
        import {{ resolveEnums }} from {json.dumps((REPOSITORY / "frooky" / "agent" / "scripts" / "build_lib" / "sdkEnums.js").as_uri())};
        let input = "";
        for await (const chunk of process.stdin) input += chunk;
        console.log(JSON.stringify(JSON.parse(input).map((config) => resolveEnums(config))));
    """
    result = subprocess.run(["node", "--input-type=module", "-e", script], input=json.dumps(configs), capture_output=True, text=True, check=True)
    assert json.loads(result.stdout) == [mark_large_integers(resolve_enums(copy.deepcopy(config))) for config in configs]


def event_line(*values: Any, **fields: Any) -> str:
    return json.dumps({"method": "f", "argsIn": [{"type": c_type, "name": "x", "value": value} for c_type, value in values], **fields}, separators=(",", ":"))


def named(c_type: str, value: Any) -> Any:
    return json.loads(name_enums_in_events(event_line((c_type, value))))["argsIn"][0]["value"]


def test_a_value_that_constants_with_different_meanings_have_stays_a_number() -> None:
    assert [named("__C.MTRCommandIDType", value) for value in (0, 2)] == [0, 2]
    # Two spellings of one constant.
    assert named("__C.MTRCommandIDType", 26) == "MTRClusterDoorLockCommandSetUserID"
    assert [named("__C.UIStackViewAlignment", value) for value in (1, 3)] == [1, "UIStackViewAlignmentCenter"]
    assert named("__C.NSFileProviderItemCapabilities", 0x1 | 0x20) == ["NSFileProviderItemCapabilitiesAllowsDeleting", "0x1"]
    assert named("__C.HKErrorCode", 0) == "HKNoError"
    # A renamed constant means the same as its old name.
    assert named("__C.LAError", -8) == "LAErrorTouchIDLockout"


def test_a_hook_file_gets_one_name_for_each_value() -> None:
    [resolved] = resolve_enums(config_of({"objcClass": "A"}, {"method": "-f:", "params": [["LAError", "code"]]}))["hookCollections"][0]["hooks"]
    constants = resolved["params"][0][2]["decoder"]["constant"]
    assert len(set(constants.values())) == len(constants)
    assert "LAErrorTouchIDLockout" in constants and "LAErrorBiometryLockout" not in constants


def test_events_name_the_values_of_apples_enums() -> None:
    assert named("__C.NSURLRequestCachePolicy", 1) == CACHE_POLICY
    assert named("Swift.Optional<__C.NSURLRequestCachePolicy>", 1) == CACHE_POLICY
    assert named("__C.CLAuthorizationStatus", 2) == "kCLAuthorizationStatusDenied"
    assert named("__C.NSComparisonResult", -1) == "NSOrderedAscending"
    assert named("__C.NSDataBase64EncodingOptions", 33) == ["NSDataBase64Encoding64CharacterLineLength", "NSDataBase64EncodingEndLineWithLineFeed"]
    assert named("Swift.Optional<__C.NSDataBase64EncodingOptions>", 33) == named("__C.NSDataBase64EncodingOptions", 33)
    assert named("__C.NSDataBase64EncodingOptions", 0) == []
    assert named("__C.NSDataWritingOptions", 0x30000000 | 0x1 | 1 << 40) == ["NSDataWritingAtomic", "NSDataWritingFileProtectionCompleteUnlessOpen", "0x10000000000"]
    # An integer beyond 2^53 is text.
    assert named("__C.NSDataWritingOptions", str(1 | 1 << 60)) == ["NSDataWritingAtomic", "0x1000000000000000"]
    assert named("__C.PHAssetCollectionSubtype", str(2**63 - 1)) == "PHAssetCollectionSubtypeAny"
    # The table has a constant of all 64 bits as -1.
    assert named("__C.UIRectCorner", str(2**64 - 1)) == ["UIRectCornerAllCorners"]
    assert named("__C.PKPassType", str(2**64 - 1)) == "PKPassTypeAny"


@pytest.mark.parametrize(
    ("c_type", "value"),
    [
        ("__C.NSURLRequestCachePolicy", 99),
        ("__C.NSURLRequestCachePolicy", "0x1"),
        ("__C.NSURLRequestCachePolicy", CACHE_POLICY),
        ("Swift.Optional<__C.NSURLRequestCachePolicy>", None),
        ("__C.NSData", 1),
        ("NSURLRequestCachePolicy", 1),
        ("long long", 1),
        ("Swift.Int", 1),
    ],
)
def test_events_keep_every_other_value(c_type: str, value: Any) -> None:
    line = event_line((c_type, value))
    assert name_enums_in_events(line + "\n") == line + "\n"


def test_events_are_named_in_every_place_and_keep_their_order_and_the_other_lines() -> None:
    policy = {"type": "__C.LAPolicy", "value": 1}
    other = '{"method": "g",  "argsIn": [{"type": "__C.NSData", "value": 1.0}]}'
    text = "\n".join([other, event_line(("__C.LAPolicy", 1), ("Swift.String", "\u2028 ü")), event_line(argsOut=[policy], returnValue=policy, time=1.5), "no event __C.", ""])

    lines = name_enums_in_events(text).split("\n")

    assert lines[0] == other
    assert json.loads(lines[1])["argsIn"] == [{"type": "__C.LAPolicy", "name": "x", "value": BIOMETRICS}, {"type": "Swift.String", "name": "x", "value": "\u2028 ü"}]
    assert list(json.loads(lines[2])) == ["method", "argsIn", "argsOut", "returnValue", "time"]
    assert json.loads(lines[2])["argsOut"][0]["value"] == json.loads(lines[2])["returnValue"]["value"] == BIOMETRICS
    assert lines[3:] == ["no event __C.", ""]


def test_flag_names_follow_the_rules_of_the_agent() -> None:
    assert _flag_names(0x7, {"C": 4, "A": 1, "B": 2}) == ["C", "A", "B"]
    assert _flag_names(0x15, {"C": 4, "A": 1, "B": 2}) == ["C", "A", "0x10"]
    assert _flag_names(0x101000, {"O_DSYNC": 0x1000, "O_SYNC": 0x101000}) == ["O_SYNC"]
    assert _flag_names(0x7, {"A": 0x3, "B": 0x6}) == ["A", "0x4"]
    assert _flag_names(0x7, {"B": 0x6, "A": 0x3}) == ["B", "0x1"]
    assert _flag_names(0, {"NONE": 0, "A": 1}) == ["NONE"]
    assert _flag_names(1, {"NONE": 0, "A": 1, "ALL": -1}) == ["A"]
    assert [_flag_names(bits, {"A": 1, "ALL": -1}) for bits in (2**32 - 1, 2**64 - 1, 2**33 - 1)] == [["ALL"], ["ALL"], ["A", "0x1fffffffe"]]
    assert [_flag_names(bits, {"TOP": -(2**31), "TWO": 3 << 30}) for bits in (1 << 31, 3 << 30)] == [["TOP"], ["TWO"]]
    assert _constant_name(2**32 - 1, {"MINUS": -1}) == "MINUS"
    assert _constant_name(1, {"ONE": 1, "UNO": 1}) == "ONE"
    # The lower 32 bits of a larger number aren't enough.
    assert [_constant_name(2**32 + value, {"NONE": 0, "TWO": 2}) for value in (0, 2)] == [None, None]
    assert _constant_name(2**64 - 1, {"MINUS": -1}) == "MINUS"


def test_a_text_of_thousands_of_digits_is_no_number() -> None:
    digits = "1" * 5000
    assert named("__C.UIKeyModifierFlags", digits) == digits


def test_the_value_that_a_set_replaced_has_its_name_too() -> None:
    returned = {"type": "__C.NSURLRequestCachePolicy", "originalValue": 1, "value": 3}
    line = name_enums_in_events(json.dumps({"method": "f", "returnValue": returned}, separators=(",", ":")))

    named_value = {"type": "__C.NSURLRequestCachePolicy", "originalValue": "NSURLRequestReloadIgnoringLocalCacheData", "value": "NSURLRequestReturnCacheDataDontLoad"}
    assert json.loads(line)["returnValue"] == named_value
