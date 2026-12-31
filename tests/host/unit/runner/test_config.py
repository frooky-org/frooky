import json
import re
import textwrap
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock

import pytest
import yaml

from frooky.runner.config import (
    _hook_config_schema,
    compile_user_script,
    load_hook_config,
    load_hook_configs,
    load_user_scripts,
    parse_hook_config,
    uses_agent_bridge,
    validate_hook_config,
)
from frooky.runner.hook_file_hints import _VALUE_SETTINGS, resolve_ref
from frooky.runner.sdk_enums import resolve_enums


class TestLoadHookConfigs:
    def test_loads_single_yaml_file(self, tmp_path):
        hook_file = tmp_path / "hooks.yaml"
        hook_file.write_text("metadata: { name: STORAGE }\nhookCollections:\n  - javaClass: com.example.Foo\n    hooks: [bar]\n")

        targets = load_hook_configs([hook_file])

        assert targets == [{"metadata": {"name": "STORAGE"}, "hookCollections": [{"javaClass": "com.example.Foo", "hooks": ["bar"]}]}]

    def test_loads_multiple_files_preserving_order(self, tmp_path):
        first = tmp_path / "first.yaml"
        first.write_text("metadata: { name: A }\nhookCollections: []\n")
        second = tmp_path / "second.yml"
        second.write_text("metadata: { name: B }\nhookCollections: []\n")

        targets = load_hook_configs([first, second])

        assert [t["metadata"]["name"] for t in targets] == ["A", "B"]

    def test_loads_yaml_with_c_safe_loader(self, tmp_path):
        hook_file = tmp_path / "hooks.yaml"
        hook_file.write_text("metadata: { name: CRYPTO }\nhookCollections:\n  - javaClass: javax.crypto.Cipher\n    hooks: [doFinal]\n")

        targets = load_hook_configs([hook_file])

        assert targets == [{"metadata": {"name": "CRYPTO"}, "hookCollections": [{"javaClass": "javax.crypto.Cipher", "hooks": ["doFinal"]}]}]

    def test_reads_only_true_and_false_as_booleans(self, tmp_path):
        hook_file = tmp_path / "hooks.yaml"
        hook_file.write_text(
            'settings: { javaStackTrace: true, nativeStackTrace: False, installEarly: TRUE }\nhookCollections:\n  - javaClass: a.b\n    hooks:\n      - on\n      - no\n      - method: yes\n        params:\n          - ["[B", b, { slice: { offset: off, length: y } }]\n          - [int, off]\n          - [int, y]\n'
        )

        [config] = load_hook_configs([hook_file])

        assert config["settings"] == {"javaStackTrace": True, "nativeStackTrace": False, "installEarly": True}
        [collection] = config["hookCollections"]
        assert collection["hooks"][:2] == ["on", "no"]
        assert collection["hooks"][2]["method"] == "yes"
        assert collection["hooks"][2]["params"] == [["[B", "b", {"slice": {"offset": "off", "length": "y"}}], ["int", "off"], ["int", "y"]]

    def test_reads_the_special_keys_of_yaml_1_1_as_text(self, tmp_path):
        hook_file = tmp_path / "hooks.yaml"
        hook_file.write_text("=: =\n<<: <<\n")

        assert parse_hook_config(hook_file) == {"=": "=", "<<": "<<"}

    def test_reads_numbers_as_yaml_1_2_does(self, tmp_path):
        hook_file = tmp_path / "hooks.yaml"
        hook_file.write_text("hex: 0x1A2b4\noctal: 0o17\nleading_zero: 012\nnegative: -5\nplus: +5\nzero: 0\nfloat: 1.5\nexponent: 1e3\ndot: .5\nquoted: '0x10'\nunderscore: 1_000\nsexagesimal: 1:30\ndate: 2026-01-01\nnull_value: null\ntilde: ~\n")

        config = parse_hook_config(hook_file)

        assert config == {
            "hex": 0x1A2B4,
            "octal": 15,
            "leading_zero": 12,
            "negative": -5,
            "plus": 5,
            "zero": 0,
            "float": 1.5,
            "exponent": 1000.0,
            "dot": 0.5,
            "quoted": "0x10",
            "underscore": "1_000",
            "sexagesimal": "1:30",
            "date": "2026-01-01",
            "null_value": None,
            "tilde": None,
        }
        assert all(type(config[key]) is int for key in ("hex", "octal", "leading_zero", "negative", "plus", "zero"))

    def test_reads_every_key_as_text(self, tmp_path):
        hook_file = tmp_path / "hooks.yaml"
        hook_file.write_text("types: { ~: hex, 1: base64, true: string }\nmetadata: { custom: { 1.5: a, <<: b } }\nhookCollections: []\n")

        config = load_hook_config(hook_file)

        assert config["types"] == {"~": "hex", "1": "base64", "true": "string"}
        assert config["metadata"]["custom"] == {"1.5": "a", "<<": "b"}

    def test_loads_the_examples_like_the_schema_validator(self):
        examples = sorted((Path(__file__).parents[4] / "docs" / "examples").rglob("*.yaml"))

        assert examples
        for config in load_hook_configs(examples):
            json.dumps(config)

    def test_validates_the_hook_files_of_the_skill_for_users(self):
        collection_keys = {"javaClass", "module", "objcClass", "swiftType"}
        pages = sorted((Path(__file__).parents[4] / "skills" / "frooky").rglob("*.md"))
        validated = 0
        for page in pages:
            for number, block in enumerate(re.findall(r"^ *```yaml\n(.*?)^ *```", page.read_text(encoding="utf-8"), re.MULTILINE | re.DOTALL), 1):
                content = yaml.safe_load(textwrap.dedent(block))
                if isinstance(content, list) and all(isinstance(item, dict) and collection_keys & item.keys() for item in content):
                    content = {"hookCollections": content}
                # Other blocks are single hooks, parameters or settings, which aren't valid on their own.
                if not (isinstance(content, dict) and "hookCollections" in content):
                    continue
                try:
                    resolve_enums(validate_hook_config(content))
                except ValueError as error:
                    pytest.fail(f"{page.name}, yaml block {number}: {error}")
                validated += 1

        assert validated >= 14

    @pytest.mark.parametrize("name", ["hooks.YAML", "hooks.yml", "hooks.txt", "hooks"])
    def test_reads_every_file_but_json_as_yaml(self, tmp_path, caplog, name):
        hook_file = tmp_path / name
        hook_file.write_text("hookCollections: []\n")

        assert load_hook_config(hook_file) == {"hookCollections": []}
        assert caplog.text == ""

    @pytest.mark.parametrize("number", [".nan", ".inf", "-.Inf", "1.0e+400"])
    def test_rejects_a_number_that_json_cannot_hold(self, tmp_path, number):
        hook_file = tmp_path / "hooks.yaml"
        hook_file.write_text(f"hookCollections: []\nmetadata: {{ custom: {{ limits: [1, {number}] }} }}\n")

        with pytest.raises(ValueError, match=r"^Invalid hook file hooks\.yaml: a number has to be finite, not (nan|-?inf)$"):
            load_hook_config(hook_file)

    def test_rejects_a_json_file_that_loads_once_it_is_renamed(self, tmp_path):
        config = {"metadata": {"name": "STORAGE"}, "hookCollections": [{"javaClass": "a.B", "hooks": ["m", {"method": "n", "params": ["int"]}]}]}
        hook_file = tmp_path / "hooks.JSON"
        hook_file.write_text(json.dumps(config, indent=2))

        with pytest.raises(ValueError, match=r"^Invalid hook file hooks\.JSON: a hook file is written in YAML.* rename it to hooks\.yaml$"):
            load_hook_configs([hook_file])

        assert load_hook_configs([hook_file.rename(tmp_path / "hooks.yaml")]) == [config]

    def test_accepts_java_and_frida_syntax_for_java_types(self):
        types = ["byte[]", "int[][]", "java.lang.String[]", "java.lang.String...", "android.content.ClipData.Item", "android.content.ClipData.Item[]"]
        types += ["[B", "[[I", "[Ljava.lang.String;", "android.content.ClipData$Item", "[Landroid.content.ClipData$Item;"]
        validate_hook_config({"hookCollections": [{"javaClass": "com.example.Foo", "hooks": [{"method": "a", "params": types}]}]})

    @pytest.mark.parametrize(
        ("arg_filter", "valid"),
        [
            ({"equals": 7}, True),
            ({"equals": "9223372036854775807"}, True),
            ({"max": 1024}, True),
            ({"startsWith": "button_"}, True),
            ({"contains": "token="}, True),
            ({"not": {"min": 10, "max": 34}}, True),
            ({"equals": 9223372036854775807}, False),
            ({"min": 1, "contains": "a"}, False),
            ({"not": {"not": {"equals": 7}}}, False),
            ({"matches": ""}, False),
            ({}, False),
            (["^a"], False),
        ],
    )
    def test_accepts_one_condition_per_arg_filter(self, arg_filter, valid):
        config = {"hookCollections": [{"module": "libc.so", "hooks": [{"symbol": "read", "params": [["int", "fd", {"argFilter": arg_filter}]]}]}]}

        if valid:
            assert validate_hook_config(config) == config
        else:
            with pytest.raises(ValueError, match="argFilter"):
                validate_hook_config(config)

    @pytest.mark.parametrize(
        ("settings", "valid"),
        [
            ({"slice": {"length": "len"}}, True),
            ({"slice": {"offset": 4}}, True),
            ({"slice": {"offset": "off", "length": "$ret"}}, True),
            ({"slice": {}}, False),
            ({"slice": "len"}, False),
            ({"slice": {"length": -1}}, False),
            ({"length": "len"}, False),
            ({"offset": 4}, False),
        ],
    )
    def test_accepts_length_and_offset_only_in_a_slice(self, settings, valid):
        config = {"hookCollections": [{"module": "libc.so", "hooks": [{"symbol": "write", "params": [["void *", "buf", settings]]}]}]}
        if valid:
            assert validate_hook_config(config) == config
        else:
            with pytest.raises(ValueError):
                validate_hook_config(config)

    @pytest.mark.parametrize(
        ("caller_filter", "valid"),
        [
            ({"equals": "libapp.so"}, True),
            ({"startsWith": "com.app."}, True),
            ({"contains": "crypto"}, True),
            ({"matches": "^lib(app|crypto)"}, True),
            ({"not": {"equals": "libapp.so"}}, True),
            (None, True),
            ({"equals": 7}, False),
            ({"min": 1}, False),
            ({"startsWith": ""}, False),
            ({"equals": "a", "contains": "a"}, False),
            ({"not": {"not": {"equals": "a"}}}, False),
            ({}, False),
            (["^libapp"], False),
        ],
    )
    def test_accepts_one_condition_per_caller_filter(self, caller_filter, valid):
        config = {"settings": {"callerFilter": caller_filter}, "hookCollections": []}

        if valid:
            assert validate_hook_config(config) == config
        else:
            with pytest.raises(ValueError, match="callerFilter"):
                validate_hook_config(config)

    @pytest.mark.parametrize("collection", [{"javaClass": "a.B"}, {"module": "a.so"}, {"objcClass": "A"}, {"swiftType": "a.B"}])
    def test_accepts_limits_at_every_level_and_a_decoder_only_on_values(self, collection):
        name, value = ("symbol", {"type": "int"}) if "module" in collection else ("method", {})

        def config(file=None, group=None, hook=None, returns=None):
            hooks = [{name: "run", "settings": hook or {}, "returns": {**value, "settings": returns or {}}}]
            return {"settings": file or {}, "hookCollections": [{**collection, "settings": group or {}, "hooks": hooks}]}

        validate_hook_config(config({"byteFormat": "hex"}, {"byteFormat": "auto"}, {"byteFormat": "string", "maxLength": 5}, {"decoder": "hex", "byteFormat": "hex", "maxLength": 3}))
        for level in ("file", "group", "hook"):
            with pytest.raises(ValueError, match="'decoder' is a setting of a parameter, a return value or an entry in 'types'"):
                validate_hook_config(config(**{level: {"decoder": "hex"}}))

    def test_accepts_types_only_at_the_top_of_the_file(self):
        types = {"GLfloat": "float", "enum color": "int", "gl::Id": "unsigned int", "Text": "char *"}
        config = {"types": types, "hookCollections": [{"module": "libgl.so", "hooks": [{"symbol": "draw", "params": [["GLfloat", "x"]]}]}]}

        assert validate_hook_config(config) == config
        for invalid in ({"GLfloat *": "float *"}, {"GLfloat;": "int"}, {"GLfloat": 4}, {"GLfloat": "float("}):
            with pytest.raises(ValueError, match="types"):
                validate_hook_config({**config, "types": invalid})
        with pytest.raises(ValueError, match="'types' was unexpected"):
            validate_hook_config({"hookCollections": [{"module": "libgl.so", "types": types, "hooks": []}]})

    @pytest.mark.parametrize(
        "types",
        [
            {"com.example.Session": {"decoder": {"fields": ["token", ["isAdmin", "admin"], ["iv", {"decoder": "hex"}], ["key", "secret", {"maxLength": 3}]], "call": ["get*"]}, "maxLength": 20}},
            {"Session": {"decoder": {"call": "getName"}}, "com.example.Api.Client": {"maxDepth": 2}, "ClipData$Item": {"decoder": "fields"}, "byte[]": {"decoder": "hex"}},
            {"uuid_t": ["unsigned char *", {"decoder": "hex", "slice": {"length": 16}}], "GLenum": ["unsigned int", {"decoder": {"constant": {"GL_LINES": 1}}}]},
            {"struct point": {"fields": [["int", "x"], ["int", "y"]], "decoder": {"fields": [["y", "top"]]}, "maxDepth": 2}, "struct stat": {"decoder": {"fields": ["st_size"]}}},
            {"NSData": {"decoder": "hex"}, "int": {"decoder": "fd"}, "struct sockaddr": {"decoder": "hex"}, "LAPolicy": {"decoder": {"constant": {"enum": "LAPolicy"}}}},
            {"MyApp.Session": {"decoder": {"fields": ["user", ["token", {"decoder": "sha256"}]]}}, "Data": {"decoder": "hex"}, "[UInt8]": {"decoder": "hex"}, "Array<Swift.Int>": {"maxItems": 5}, "[String: Any]": {"maxDepth": 2}},
        ],
    )
    def test_accepts_settings_for_all_values_of_a_type(self, types):
        validate_hook_config({"types": types, "hookCollections": [{"javaClass": "a.B", "hooks": ["f"]}, {"module": "libapp.so", "hooks": ["f"]}]})

    @pytest.mark.parametrize(
        ("types", "message"),
        [
            ({"com.example.*": {"decoder": "fields"}}, ": 'com.example.*' is a pattern, which 'types' doesn't take: name each class, or a class or an interface that all of them extend or implement"),
            ({"GLfloat *": "float *"}, ": 'GLfloat *' is a pointer: name the type that it points to, e.g. GLfloat"),
            ({"a.B": {"fields": ["token"]}}, ".a.B.fields[0]: a field of a C struct has a type and a name, e.g. [int, token]. The fields of a Java class are a decoder, i.e. { decoder: { fields: [token] } }"),
            ({"a.B": {"call": ["getName"]}}, ".a.B: 'call' is a decoder, i.e. { decoder: { call: [...] } }"),
            ({"a.B": {"decoder": "call"}}, ".a.B.decoder: 'call' needs the methods to call, e.g. { call: [getName, isAdmin] }"),
            ({"a.B": {"decoder": "hashCode"}}, ".a.B.decoder: the id of an object is a setting, next to any decoder, i.e. { objectId: true }"),
            ({"a.B": {"decoder": "objectId"}}, ".a.B.decoder: the id of an object is a setting, next to any decoder, i.e. { objectId: true }"),
            ({"a.B": {"decoder": "getters"}}, ".a.B.decoder: 'getters' is called 'call'. 'call' needs the methods to call, e.g. { call: [getName, isAdmin] }"),
            ({"a.B": {"decoder": {"getters": ["getName"]}}}, ".a.B.decoder: 'getters' is called 'call', e.g. { call: [getName, isAdmin] }"),
            ({"a.B": {"decoder": {"fields": ["token"], "constant": {"A": 1}}}}, ".a.B.decoder: a value has one decoder, not 'fields' and 'constant'. Only 'fields' and 'call' can be combined"),
            ({"Mode": ["int", {"decoder": "constant"}]}, ".Mode[1].decoder: 'constant' needs the names and values here, e.g. { constant: { AF_INET: 2 } }, or on iOS an enum of Apple's, e.g. { constant: { enum: LAPolicy } }"),
            ({"NSData *": {"decoder": "hex"}}, ": 'NSData *' is a pointer: name the type that it points to, e.g. NSData"),
        ],
    )
    def test_says_what_to_write_in_types_instead(self, types, message):
        with pytest.raises(ValueError) as error:
            validate_hook_config({"types": types, "hookCollections": [{"javaClass": "a.B", "hooks": ["f"]}]})
        assert str(error.value) == f"types{message}"

    def test_lists_the_decoders_of_all_kinds_of_hooks_once_for_an_unknown_one_in_types(self):
        with pytest.raises(ValueError) as error:
            validate_hook_config({"types": {"a.B": {"decoder": "nope"}}, "hookCollections": [{"javaClass": "a.B", "hooks": ["f"]}]})
        message = str(error.value)
        assert message.startswith("types.a.B.decoder: 'nope' is not one of ['string', ")
        assert [message.count(f"'{name}'") for name in ("nope", "string", "utf16")] == [1, 1, 1]

    def test_accepts_the_constants_of_a_decoder_next_to_its_name(self):
        def config(target, decoder):
            return {"hookCollections": [{target: "a", "hooks": [{"symbol" if target == "module" else "method": "run", "params": [["int", "flags", {"decoder": decoder}]]}]}]}

        for decoder in ("bitmask", {"bitmask": {"A": 1}}, {"constant": {"class": "a.B", "names": "A_*"}}):
            validate_hook_config(config("javaClass", decoder))
        validate_hook_config(config("module", {"constant": {"A": 1}}))
        for target, decoder in [("module", {"constant": {"class": "a.B"}}), ("module", {"hex": {"A": 1}}), ("javaClass", {"constant": {"A": 1}, "bitmask": {"A": 1}})]:
            with pytest.raises(ValueError, match="decoder"):
                validate_hook_config(config(target, decoder))

    def test_metadata_has_fixed_fields_and_custom_for_own_ones(self):
        metadata = {
            "id": "weak-ciphers_v2.1",
            "name": "Weak ciphers",
            "description": "d",
            "platform": "Android",
            "tags": ["MASVS-CRYPTO-1", "CWE-327"],
            "version": 2,
            "author": "a",
            "severity": "high",
            "references": ["https://example.com", "MASTG test of weak ciphers"],
            "custom": {"cwe": 327, "owners": ["a", {"b": None}]},
        }
        validate_hook_config({"metadata": metadata, "hookCollections": []})
        validate_hook_config({"metadata": {}, "hookCollections": []})

        with pytest.raises(ValueError, match=r"metadata: 'tag' is no field of 'metadata'.*custom: \{ tag: \.\.\. \}"):
            validate_hook_config({"metadata": {"tag": ["CWE-327"]}, "hookCollections": []})
        with pytest.raises(ValueError, match="'category', 'cwe' are no fields of 'metadata'"):
            validate_hook_config({"metadata": {"category": "CRYPTO", "cwe": 327}, "hookCollections": []})
        for field, value in [("id", "weak ciphers"), ("id", ""), ("severity", "High"), ("severity", 3), ("tags", "CWE-327"), ("references", [1]), ("custom", 42), ("version", 1.5)]:
            with pytest.raises(ValueError, match=f"metadata.{field}"):
                validate_hook_config({"metadata": {field: value}, "hookCollections": []})

    @pytest.mark.parametrize("metadata", ["", "Crypto", "[a]"])
    @pytest.mark.parametrize("collection", ["javaClass: a.B, hooks: [f]", "module: libc.so, hooks: [f]", "objcClass: A, hooks: ['-f']", "swiftType: A, hooks: [f]"])
    def test_says_that_metadata_needs_fields(self, tmp_path, metadata, collection):
        hook_file = tmp_path / "hooks.yaml"
        hook_file.write_text(f"metadata: {metadata}\nhookCollections: [{{ {collection} }}]\n")

        with pytest.raises(ValueError) as error:
            load_hook_config(hook_file)

        assert str(error.value) == "Invalid hook file hooks.yaml: metadata: 'metadata' needs fields, e.g. metadata: { name: My hooks }, or remove it"

    def test_validates_against_json_schema(self, tmp_path):
        validate_hook_config({"schemaVersion": 1, "metadata": {"name": "n"}, "hookCollections": []})

        with pytest.raises(ValueError, match="schemaVersion"):
            validate_hook_config({"schemaVersion": 2, "hookCollections": []})
        with pytest.raises(ValueError, match="hookCollections"):
            validate_hook_config({"metadata": {"name": "missing collections"}})
        with pytest.raises(ValueError, match="retTyp"):
            validate_hook_config({"hookCollections": [{"javaClass": "com.example.Foo", "hooks": [{"method": "qux", "params": ["int"], "retTyp": {}}]}]})
        with pytest.raises(ValueError, match="javaClass"):
            validate_hook_config({"hookCollections": [{"javaClass": "Lcom/example/Foo;", "hooks": ["bar"]}]})
        for java_type in ("byte[", "java.util.List<java.lang.String>", "Ljava/lang/String;"):
            with pytest.raises(ValueError, match="params"):
                validate_hook_config({"hookCollections": [{"javaClass": "com.example.Foo", "hooks": [{"method": "a", "params": [java_type]}]}]})
        with pytest.raises(ValueError, match="params"):
            validate_hook_config({"hookCollections": [{"module": "libc.so", "hooks": [{"symbol": "a", "params": ["java.lang.String"]}]}]})
        with pytest.raises(ValueError, match="decoder"):
            validate_hook_config({"hookCollections": [{"javaClass": "com.example.Foo", "hooks": [{"method": "bar", "returns": {"decoder": "fd"}}]}]})
        with pytest.raises(ValueError, match="decoder"):
            validate_hook_config({"hookCollections": [{"module": "libc.so", "hooks": [{"symbol": "open", "params": [["const char *", "path", {"decoder": {"call": ["getName"]}}]]}]}]})
        with pytest.raises(ValueError, match="decoder"):
            validate_hook_config({"hookCollections": [{"swiftType": "Foo", "hooks": [{"method": "bar", "returns": {"decoder": "fd"}}]}]})
        with pytest.raises(ValueError, match="params"):
            validate_hook_config({"hookCollections": [{"swiftType": "Foo", "hooks": [{"method": "bar(_:)", "params": [{"name": "value"}]}]}]})
        with pytest.raises(ValueError, match="errno"):
            validate_hook_config({"hookCollections": [{"module": "libc.so", "hooks": [{"symbol": "unlink", "params": [["const char *", "path", {"errno": True}]]}]}]})
        with pytest.raises(ValueError, match="errno"):
            validate_hook_config({"hookCollections": [{"module": "libc.so", "hooks": [["unlink", {"errno": True}]]}]})
        with pytest.raises(ValueError, match="errno"):
            validate_hook_config({"hookCollections": [{"objcClass": "NSData", "hooks": [{"method": "-length", "returns": {"errno": True}}]}]})

        bad = tmp_path / "broken.yaml"
        bad.write_text("unknownKey: 1\nhookCollections: []\n")
        with pytest.raises(ValueError, match=r"Invalid hook file broken\.yaml.*unknownKey"):
            load_hook_config(bad)


class TestSliceNames:
    @staticmethod
    def load(tmp_path: Path, params: str, *, collection: str = "module: libapp.so", name: str = "symbol", types: str = "{}") -> dict:
        path = tmp_path / "hooks.yaml"
        path.write_text(f"types: {types}\nhookCollections: [{{ {collection}, hooks: [open, {{ {name}: copy, params: {params} }}] }}]")
        return load_hook_config(path)

    @pytest.mark.parametrize(
        "params",
        [
            "[[void *, src, { slice: { length: len } }], [size_t, len], [void *, dst], [size_t, len]]",
            "[{ type: void *, name: src, settings: { slice: { offset: 2, length: len } } }, { type: size_t, name: len }, [size_t, len, { decoder: hex }]]",
        ],
    )
    def test_rejects_a_slice_whose_name_several_parameters_have(self, tmp_path, params):
        message = "hookCollections[0].hooks[1].params[0]: 'slice.length: len' names 2 parameters of the hook. Give each one its own name"
        with pytest.raises(ValueError, match=re.escape(message)):
            self.load(tmp_path, params)

    @pytest.mark.parametrize(
        "params",
        [
            "[[void *, src, { slice: { length: len } }], [size_t, len]]",
            "[int, [void *, { slice: { length: 4 } }], [int, x], [int, x]]",
            "[[void *, a, { direction: out, slice: { length: $ret } }], [void *, a]]",
        ],
    )
    def test_accepts_a_repeated_name_that_no_slice_uses(self, tmp_path, params):
        self.load(tmp_path, params)

    @pytest.mark.parametrize(
        ("params", "problem"),
        [
            ("[[void *, src, { slice: { length: Len } }], [size_t, len]]", "'slice.length: Len' names none of the parameters of the hook, only src, len"),
            ("[[void *, src, { slice: { offset: off, length: 4 } }], size_t]", "'slice.offset: off' names none of the parameters of the hook, only src"),
            ("[[void *, { slice: { length: len } }], size_t]", "'slice.length: len' names none of the parameters of the hook"),
            ("[[void *, src, { slice: { length: $ret } }]]", "'slice.length: $ret' needs 'direction: out', as the return value only exists after the call"),
            ("[[void *, src, { direction: inout, slice: { length: $ret } }]]", "'slice.length: $ret' needs 'direction: out', as the return value only exists after the call"),
        ],
    )
    def test_rejects_a_slice_whose_value_the_hook_does_not_have(self, tmp_path, params, problem):
        with pytest.raises(ValueError) as error:
            self.load(tmp_path, params)
        assert str(error.value) == f"Invalid hook file hooks.yaml: hookCollections[0].hooks[1].params[0]: {problem}"

    def test_leaves_the_names_in_the_symbol_of_a_swift_method_to_the_agent(self, tmp_path):
        swift = {"collection": "swiftType: App.Api", "name": "method"}
        self.load(tmp_path, "[[UnsafeRawPointer, bytes, { slice: { length: count } }], Int]", **swift)
        with pytest.raises(ValueError, match=re.escape("'slice.length: count' names none of the parameters of the hook, only bytes, n")):
            self.load(tmp_path, "[[UnsafeRawPointer, bytes, { slice: { length: count } }], [Int, n]]", **swift)
        with pytest.raises(ValueError, match=re.escape("'slice.length: n' names 2 parameters of the hook")):
            self.load(tmp_path, "[[UnsafeRawPointer, bytes, { slice: { length: n } }], [Int, n], [Int, n], Int]", **swift)

    @pytest.mark.parametrize(
        ("fields", "problem"),
        [
            ("[[void *, data, { slice: { length: size } }], [int, len]]", "types.struct s.fields[0]: 'slice.length: size' names none of the fields of the struct, only data, len"),
            ("[[void *, data, { slice: { length: $ret } }], [int, len]]", "types.struct s.fields[0]: 'slice.length: $ret' names none of the fields of the struct, only data, len"),
            ("[[int, len], { type: int, name: len }]", "types.struct s: 2 fields are called 'len'. Give each one its own name"),
        ],
    )
    def test_checks_the_fields_of_a_struct_in_the_same_way(self, tmp_path, fields, problem):
        self.load(tmp_path, "[int]", types="{ struct s: { fields: [[void *, data, { slice: { length: len } }], [int, len]] }, a.B: { decoder: { fields: [a, a] } } }")
        with pytest.raises(ValueError) as error:
            self.load(tmp_path, "[int]", types=f"{{ struct s: {{ fields: {fields} }} }}")
        assert str(error.value) == f"Invalid hook file hooks.yaml: {problem}"


class TestCompileUserScript:
    def test_compiles_typescript(self, tmp_path):
        ts_file = tmp_path / "unlock.ts"
        ts_file.write_text("const msg: string = 'hello'; console.log(msg);")

        compiled = compile_user_script(ts_file)

        assert "console.log" in compiled
        assert "msg" in compiled

    def test_turns_bridge_imports_into_require_calls(self, tmp_path):
        ts_file = tmp_path / "unlock.ts"
        ts_file.write_text("import Java from 'frida-java-bridge';\nconst n: number = 42;\nJava.perform(() => console.log(n));")

        compiled = compile_user_script(ts_file)

        assert '__require("frida-java-bridge")' in compiled
        assert "const n: number" not in compiled

    def test_compiles_javascript_with_an_import(self, tmp_path):
        js_file = tmp_path / "unlock.js"
        js_file.write_text('import Java from "frida-java-bridge";\nJava.perform(() => {});')

        compiled = compile_user_script(js_file)

        assert '__require("frida-java-bridge")' in compiled
        assert "import Java" not in compiled

    def test_compiles_javascript_with_named_import(self, tmp_path):
        js_file = tmp_path / "unlock.js"
        js_file.write_text('import { Java, perform } from "frida-java-bridge";\nperform(() => {});')

        compiled = compile_user_script(js_file)

        assert '__require("frida-java-bridge")' in compiled
        assert "import {" not in compiled

    def test_compilation_failure_raises_value_error(self, tmp_path):
        ts_file = tmp_path / "broken.ts"
        ts_file.write_text("const x = ;")

        with pytest.raises(ValueError, match=r"Failed to compile broken\.ts"):
            compile_user_script(ts_file)


class TestUsesAgentBridge:
    @pytest.mark.parametrize(
        "source",
        [
            'var import_bridge = __toESM(__require("frida-java-bridge"));',
            'var Java = __require("frida-java-bridge");',
            'const { Java, perform } = require("frida-java-bridge");',
            "Java.perform(() => {});",
        ],
    )
    def test_detects_the_java_bridge_on_android(self, source):
        assert uses_agent_bridge(source, "android")
        assert not uses_agent_bridge(source, "ios")

    @pytest.mark.parametrize(
        "source",
        [
            'var import_frida_objc_bridge = __toESM(__require("frida-objc-bridge"));',
            'const { classes } = require("frida-objc-bridge");',
            "ObjC.classes.NSString.alloc();",
            'var import_frida_swift_bridge = __toESM(__require("frida-swift-bridge"));',
            "Swift.available;",
        ],
    )
    def test_detects_the_objc_and_swift_bridges_on_ios(self, source):
        assert uses_agent_bridge(source, "ios")
        assert not uses_agent_bridge(source, "android")

    @pytest.mark.parametrize(
        "source",
        ["Interceptor.attach(ptr(1), {});", "const JavaScript = 1;", "var java = 1;", "var ObjCount = 1;", "const SwiftUI = 1;"],
    )
    @pytest.mark.parametrize("platform", ["android", "ios"])
    def test_ignores_scripts_without_a_bridge(self, source, platform):
        assert not uses_agent_bridge(source, platform)

    def test_ignores_a_platform_without_bridges(self):
        assert not uses_agent_bridge("Java.perform(() => {});", "linux")


class TestLoadUserScripts:
    def test_runs_a_script_using_the_java_bridge_in_the_agent(self, tmp_path):
        script_path = tmp_path / "unlock.js"
        script_path.write_text("Java.perform(() => {});")
        session, agent = MagicMock(), MagicMock()

        scripts = load_user_scripts(session, agent, [script_path], MagicMock(), "android")

        name, source = agent.exports_sync.load_user_script.call_args[0]
        assert name == "unlock.js"
        assert "Java.perform(" in source
        session.create_script.assert_not_called()
        assert scripts == []

    def test_loads_a_script_without_the_java_bridge_as_its_own_script(self, tmp_path):
        script_path = tmp_path / "script.js"
        script_path.write_text("console.log('hi')")
        session, agent = MagicMock(), MagicMock()
        script_mock = session.create_script.return_value

        scripts = load_user_scripts(session, agent, [script_path], MagicMock(), "android", "v8")

        assert "console.log(" in session.create_script.call_args[0][0]
        assert session.create_script.call_args[1]["runtime"] == "v8"
        script_mock.set_log_handler.assert_called_once()
        script_mock.load.assert_called_once()
        agent.exports_sync.load_user_script.assert_not_called()
        assert scripts == [script_mock]

    def test_keeps_the_order_of_the_scripts(self, tmp_path):
        paths = [tmp_path / "a.js", tmp_path / "b.ts", tmp_path / "c.js"]
        paths[0].write_text("Java.perform(() => {});")
        paths[1].write_text("send('b');")
        paths[2].write_text('import Java from "frida-java-bridge";\nJava.perform(() => {});')
        session, agent = MagicMock(), MagicMock()
        order = []
        agent.exports_sync.load_user_script.side_effect = lambda name, source: order.append(name)
        session.create_script.return_value.load.side_effect = lambda: order.append("b.ts")

        load_user_scripts(session, agent, paths, MagicMock(), "android")

        assert order == ["a.js", "b.ts", "c.js"]

    def test_warns_once_when_loading_java_bridge_user_scripts(self, tmp_path):
        a = tmp_path / "a.js"
        b = tmp_path / "b.js"
        a.write_text("Java.perform(() => {});")
        b.write_text('import Java from "frida-java-bridge";\nJava.perform(() => {});')
        feed = MagicMock()

        load_user_scripts(MagicMock(), MagicMock(), [a, b], feed, "android")

        warn_calls = [call for call in feed.log.call_args_list if call.args[0] == "warn"]
        assert len(warn_calls) == 1
        assert "frida-java-bridge" in warn_calls[0].args[1]

    def test_does_not_warn_for_native_only_user_scripts(self, tmp_path):
        script_path = tmp_path / "native.js"
        script_path.write_text("console.log('hi')")
        feed = MagicMock()

        load_user_scripts(MagicMock(), MagicMock(), [script_path], feed, "android")

        feed.log.assert_not_called()

    def test_names_the_script_that_fails_to_load(self, tmp_path):
        script_path = tmp_path / "unlock.js"
        script_path.write_text("Java.perform(() => {});")
        agent = MagicMock()
        agent.exports_sync.load_user_script.side_effect = Exception("ReferenceError: foo is not defined")

        with pytest.raises(RuntimeError, match=r"Failed to load unlock\.js: ReferenceError: foo is not defined"):
            load_user_scripts(MagicMock(), agent, [script_path], MagicMock(), "android")

    @pytest.mark.parametrize(
        "content",
        [
            'import ObjC from "frida-objc-bridge";\nconsole.log(ObjC.available);',
            'import { classes } from "frida-objc-bridge";\nconsole.log(classes.NSString);',
            "console.log(ObjC.classes.NSString);",
            'import Swift from "frida-swift-bridge";\nconsole.log(Swift.available);',
        ],
    )
    def test_runs_a_script_using_the_objc_or_swift_bridge_in_the_ios_agent(self, tmp_path, content):
        script_path = tmp_path / "unpin.js"
        script_path.write_text(content)
        session, agent, feed = MagicMock(), MagicMock(), MagicMock()

        scripts = load_user_scripts(session, agent, [script_path], feed, "ios")

        name, source = agent.exports_sync.load_user_script.call_args[0]
        assert name == "unpin.js"
        assert "console.log(" in source
        session.create_script.assert_not_called()
        feed.log.assert_not_called()
        assert scripts == []

    def test_loads_a_script_using_the_objc_bridge_on_android_as_its_own_script(self, tmp_path):
        script_path = tmp_path / "unpin.js"
        script_path.write_text('import ObjC from "frida-objc-bridge";\nconsole.log(ObjC.available);')
        session, agent = MagicMock(), MagicMock()

        scripts = load_user_scripts(session, agent, [script_path], MagicMock(), "android")

        agent.exports_sync.load_user_script.assert_not_called()
        assert scripts == [session.create_script.return_value]

    def test_loads_a_script_using_the_java_bridge_on_ios_as_its_own_script(self, tmp_path):
        script_path = tmp_path / "unlock.js"
        script_path.write_text("Java.perform(() => {});")
        session, agent = MagicMock(), MagicMock()

        scripts = load_user_scripts(session, agent, [script_path], MagicMock(), "ios")

        agent.exports_sync.load_user_script.assert_not_called()
        assert scripts == [session.create_script.return_value]

    def test_keeps_the_order_of_the_scripts_on_ios(self, tmp_path):
        paths = [tmp_path / "a.js", tmp_path / "b.ts", tmp_path / "c.js"]
        paths[0].write_text('import ObjC from "frida-objc-bridge";\nconsole.log(ObjC.available);')
        paths[1].write_text("send('b');")
        paths[2].write_text("console.log(Swift.available);")
        session, agent = MagicMock(), MagicMock()
        order = []
        agent.exports_sync.load_user_script.side_effect = lambda name, source: order.append(name)
        session.create_script.return_value.load.side_effect = lambda: order.append("b.ts")

        load_user_scripts(session, agent, paths, MagicMock(), "ios")

        assert order == ["a.js", "b.ts", "c.js"]


class TestForms:
    NATIVE = {"module": "libc.so"}
    JAVA = {"javaClass": "a.B"}
    OBJC = {"objcClass": "Foo"}
    FD = {"decoder": "fd"}

    @staticmethod
    def validate(collection: dict, hook: object) -> None:
        validate_hook_config({"hookCollections": [collection | {"hooks": [hook]}]})

    @pytest.mark.parametrize("settings", [{"byteFormat": "hex"}, {}])
    def test_accepts_the_short_and_long_forms_of_a_hook(self, settings):
        for collection, key in ((self.NATIVE, "symbol"), (self.JAVA, "method"), ({"swiftType": "A.B"}, "method")):
            for hook in ("f", ["f", settings], {key: "f"}, {key: "f", "settings": settings}):
                self.validate(collection, hook)

    @pytest.mark.parametrize(
        "value",
        ["int", ["int", "fd"], ["int", FD], ["int", "fd", FD], {"type": "int"}, {"type": "int", "name": "fd"}, {"type": "int", "name": "fd", "settings": FD}],
    )
    def test_accepts_the_same_forms_for_a_parameter_and_a_native_return_value(self, value):
        self.validate(self.NATIVE, {"symbol": "f", "params": [value], "returns": value})

    @pytest.mark.parametrize("returns", [{"decoder": "hex"}, {"settings": {"decoder": "hex"}}])
    def test_accepts_only_settings_for_the_return_value_of_a_method(self, returns):
        self.validate(self.JAVA, {"method": "f", "returns": returns})
        with pytest.raises(ValueError, match="returns: frooky finds the return type of a method itself"):
            self.validate(self.JAVA, {"method": "f", "returns": {"type": "int"}})

    @pytest.mark.parametrize(
        ("hook", "message"),
        [
            ({"symbol": "f", "byteFormat": "hex"}, r"hooks\[0\]: 'byteFormat' belongs in 'settings'"),
            ({"symbol": "f", "params": [{"type": "int", "name": "fd", "decoder": "fd"}]}, r"params\[0\]: 'decoder' belongs in 'settings'"),
            ({"symbol": "f", "returns": {"type": "int", "errno": True}}, "returns: 'errno' belongs in 'settings'"),
            ({"symbol": "f", "params": [["int", "fd", {"callerFilter": None}]]}, r"params\[0\]\[2\]: 'callerFilter' is a setting of a hook, a hook collection or the file"),
            (["f", {"decoder": "hex"}], "'decoder' is a setting of a parameter, a return value or an entry in 'types'"),
            ({"symbol": "f", "returns": ["int", {"direction": "out"}]}, "'direction' is a setting of a parameter"),
            ({"symbol": "f", "returns": ["int", {"argFilter": {"equals": 1}}]}, "'argFilter' is a setting of a parameter, use 'returnFilter' here"),
            ({"symbol": "f", "params": [["int", {"returnFilter": {"equals": 1}}]]}, "'returnFilter' is a setting of a return value, use 'argFilter' here"),
            ({"symbol": "f", "settings": {"returnFilter": {"equals": 1}}}, "'returnFilter' is a setting of a return value, not possible here"),
            ({"symbol": "f", "settings": {"includeSubclasses": True}}, "'includeSubclasses' belongs on a 'javaClass' or 'objcClass' hook collection, not in 'settings'"),
            ({"symbol": "f", "includeSubclasses": True}, "'includeSubclasses' belongs on a 'javaClass' or 'objcClass' hook collection, not here"),
        ],
    )
    def test_says_where_a_misplaced_setting_belongs(self, hook, message):
        with pytest.raises(ValueError, match=message) as error:
            self.validate(self.NATIVE, hook)
        assert ";" not in str(error.value)

    @pytest.mark.parametrize("key", ["javaClass", "objcClass"])
    def test_accepts_include_subclasses_on_java_and_objc_collections(self, key):
        for value in (True, False):
            validate_hook_config({"hookCollections": [{key: "Foo", "includeSubclasses": value, "hooks": ["f"]}]})
        with pytest.raises(ValueError, match=f"belongs on the hook collection, next to '{key}', not here"):
            validate_hook_config({"hookCollections": [{key: "Foo", "hooks": [{"method": "f", "includeSubclasses": True}]}]})
        with pytest.raises(ValueError, match="'includeSubclasses' belongs on a 'javaClass' or 'objcClass' hook collection, not in 'settings'"):
            validate_hook_config({"settings": {"includeSubclasses": True}, "hookCollections": [{key: "Foo", "hooks": ["f"]}]})

    @pytest.mark.parametrize("key", ["javaClass", "objcClass"])
    def test_a_mistake_next_to_include_subclasses_is_not_blamed_on_it(self, key):
        with pytest.raises(ValueError, match="'unknown' was unexpected") as error:
            validate_hook_config({"hookCollections": [{key: "Foo", "includeSubclasses": True, "unknown": 1, "hooks": ["f"]}]})
        assert "is only for" not in str(error.value)

    @pytest.mark.parametrize("key", ["module", "swiftType"])
    def test_rejects_include_subclasses_on_other_collections(self, key):
        with pytest.raises(ValueError, match="'includeSubclasses' is only for 'javaClass' and 'objcClass' collections"):
            validate_hook_config({"hookCollections": [{key: "Foo", "includeSubclasses": True, "hooks": ["f"]}]})

    @pytest.mark.parametrize(
        ("platform", "keys", "message"),
        [
            (None, ["javaClass", "module", "objcClass"], r"^hookCollections\[2\]: 'objcClass' is only for iOS, and 'javaClass' in the same file only for Android\. Write a hook file for each platform$"),
            (None, ["swiftType", "javaClass"], r"^hookCollections\[0\]: 'swiftType' is only for iOS, and 'javaClass'"),
            ("iOS", ["module", "javaClass"], r"^hookCollections\[1\]: 'javaClass' is only for Android, but 'metadata' says 'platform: iOS'$"),
            ("Android", ["swiftType"], r"^hookCollections\[0\]: 'swiftType' is only for iOS, but 'metadata' says 'platform: Android'$"),
        ],
    )
    def test_rejects_hooks_of_two_platforms_in_one_file(self, platform, keys, message):
        config = {"hookCollections": [{key: "Foo", "hooks": ["f"]} for key in keys]}
        with pytest.raises(ValueError, match=message):
            validate_hook_config({**config, "metadata": {"platform": platform}} if platform else config)

    @pytest.mark.parametrize("hooks", [["f"], ["f()", {"method": "g()"}, ["h", ["String"]]]])
    @pytest.mark.parametrize("key", ["swiftClass", "swiftStruct", "swiftEnum"])
    def test_names_the_key_of_every_swift_type_once(self, key, hooks):
        with pytest.raises(ValueError, match=rf"^hookCollections\[0\]: '{key}' is called 'swiftType', for a class, a struct or an enum, i\.e\. swiftType: Foundation\.URL$"):
            validate_hook_config({"hookCollections": [{key: "Foundation.URL", "hooks": hooks}]})

    @pytest.mark.parametrize(
        ("collection", "hook", "message"),
        [
            ("JAVA", {"method": "f", "params": [["int", "a", {"maxLength": "x"}]]}, ".params[0][2].maxLength: 'x' is not of type 'integer'"),
            ("JAVA", ["f", "b"], "[1]: 'b' is not of type 'object'"),
            ("JAVA", ["f"], ": ['f'] is too short"),
            ("NATIVE", {"symbol": "f", "returns": ["int", {"maxLength": "x"}]}, ".returns[1].maxLength: 'x' is not of type 'integer'"),
            ("NATIVE", ["f", ["int"]], "[1]: ['int'] is not of type 'object'"),
            ("NATIVE", ["f", {"nope": 1}], "[1]: Additional properties are not allowed ('nope' was unexpected)"),
        ],
    )
    def test_a_mistake_in_a_list_has_one_message(self, collection, hook, message):
        with pytest.raises(ValueError) as error:
            self.validate(getattr(self, collection), hook)
        assert str(error.value) == f"hookCollections[0].hooks[0]{message}"

    @pytest.mark.parametrize(
        ("settings", "message"),
        [
            ({"max_length": 5}, ": 'max_length' is unknown, did you mean 'maxLength'?"),
            ({"maxItem": 5, "objectID": True}, ": 'maxItem' is unknown, did you mean 'maxItems'?; hookCollections[0].hooks[0].params[0][2]: 'objectID' is unknown, did you mean 'objectId'?"),
            ({"maxLength": None}, ".maxLength: 'maxLength' has no value"),
            ({"length": "len"}, ": 'length' belongs in 'slice', i.e. { slice: { length: len } }"),
            ({"decoder": {"hex": {"maxLength": 5}}}, ".decoder: 'hex' has no options, and settings are next to the decoder, e.g. { decoder: hex, maxLength: 20 }"),
            ({"slice": {}}, ".slice: 'slice' needs a length, an offset or both, e.g. slice: { length: len }"),
            ({"slice": 16}, ".slice: 'slice' needs a length, an offset or both, e.g. slice: { length: 16 }"),
            ({"slice": [0, "len"]}, ".slice: 'slice' names its values, i.e. slice: { offset: 0, length: len }"),
            ({"slice": {"size": 5}}, ".slice: 'size' is called 'length'"),
            ({"slice": {"offset": 1, "end": 5}}, ".slice: 'slice' has no 'end', only an 'offset' and the 'length' from there"),
            ({"slice": {"length": 5, "maxItems": 5}}, ".slice: 'maxItems' belongs next to 'slice', not in it"),
            ({"slice": {"length": "16"}}, ".slice.length: a number has no quotes, i.e. length: 16"),
            ({"slice": {"length": "len - 1"}}, ".slice.length: 'length' needs the name of a parameter, a whole number or $ret, not \"len - 1\". frooky doesn't calculate with them"),
            ({"slice": {"offset": 1.5}}, ".slice.offset: 'offset' needs the name of a parameter, a whole number or $ret, not 1.5"),
            ({"slice": {"length": 2**53}}, ".slice.length: 9007199254740992 is greater than the maximum of 9007199254740991"),
        ],
    )
    def test_says_what_to_write_instead_of_a_wrong_decoder_setting(self, settings, message):
        with pytest.raises(ValueError) as error:
            self.validate(self.NATIVE, {"symbol": "f", "params": [["void *", "buf", settings]]})
        assert str(error.value) == f"hookCollections[0].hooks[0].params[0][2]{message}"

    @pytest.mark.parametrize("length", ["len", "$ret"])
    def test_takes_only_numbers_in_the_slice_of_a_type(self, length):
        def config(slice_length):
            return {"types": {"uuid_t": ["unsigned char *", {"slice": {"length": slice_length}}]}, "hookCollections": [{"module": "Foo", "hooks": ["f"]}]}

        validate_hook_config(config(16))
        with pytest.raises(ValueError, match=r"^types\.uuid_t\[1\]\.slice\.length: 'length' needs a number here, as a type has no parameters$"):
            validate_hook_config(config(length))

    @pytest.mark.parametrize("keys", [["javaClass", "module"], ["module", "objcClass", "swiftType"], ["module"]])
    def test_accepts_native_hooks_with_those_of_either_platform(self, keys):
        validate_hook_config({"hookCollections": [{key: "Foo", "hooks": ["f"]} for key in keys]})

    @pytest.mark.parametrize("in_hook", [None, lambda settings: ["f", settings], lambda settings: {"method": "f", "settings": settings}])
    @pytest.mark.parametrize(
        ("key", "setting", "message"),
        [
            ("javaClass", "installEarly", "'installEarly' is only for native hooks on Android"),
            ("javaClass", "nativeStackTrace", "'nativeStackTrace' isn't for Java hooks, use 'javaStackTrace' here"),
            ("objcClass", "installEarly", "'installEarly' is only for native hooks on Android"),
            ("objcClass", "javaStackTrace", "'javaStackTrace' is only for Android, use 'nativeStackTrace' here"),
            ("swiftType", "javaStackTrace", "'javaStackTrace' is only for Android, use 'nativeStackTrace' here"),
        ],
    )
    def test_rejects_a_setting_that_a_kind_of_hook_cannot_use(self, key, setting, message, in_hook):
        collection = {key: "Foo", "hooks": [in_hook({setting: True})]} if in_hook else {key: "Foo", "hooks": ["f"], "settings": {setting: True}}
        with pytest.raises(ValueError, match=rf"^hookCollections\[0\][^ ]*: {message}$"):
            validate_hook_config({"hookCollections": [collection]})
        # As a default of the file, it is for the hooks that can use it.
        validate_hook_config({"settings": {setting: True}, "hookCollections": [{key: "Foo", "hooks": ["f"]}]})

    @pytest.mark.parametrize("setting", ["installEarly", "javaStackTrace"])
    def test_rejects_the_settings_of_android_on_native_hooks_of_ios(self, setting):
        for native in ({"settings": {setting: True}, "hooks": ["f"]}, {"hooks": [["f", {setting: True}]]}, {"hooks": [{"symbol": "f", "settings": {setting: True}}]}):
            collections = [{"module": "Foo", **native}]
            validate_hook_config({"hookCollections": collections})
            validate_hook_config({"hookCollections": [*collections, {"javaClass": "Foo", "hooks": ["f"]}]})
            for config in ({"metadata": {"platform": "iOS"}, "hookCollections": collections}, {"hookCollections": [*collections, {"objcClass": "Foo", "hooks": ["f"]}]}):
                with pytest.raises(ValueError, match=rf"^hookCollections\[0\][^ ]*: '{setting}' is only for"):
                    validate_hook_config(config)

    @pytest.mark.parametrize(
        ("collection", "hook", "name"),
        [
            ({"module": "libssl.so"}, {"symbol": "f"}, "int (*)(int, X509_STORE_CTX *)"),
            ({"objcClass": "Foo"}, {"method": "-f:"}, "void (^)(BOOL, NSError *)"),
            ({"objcClass": "Foo"}, {"method": "-f:"}, "NSDictionary<NSString *, id> *"),
        ],
    )
    def test_takes_a_type_with_a_comma_only_with_quotes(self, collection, hook, name):
        def config(param):
            return {"hookCollections": [{**collection, "hooks": [{**hook, "params": [param]}]}]}

        validate_hook_config(config([name, "value"]))
        # As YAML reads it without quotes.
        with pytest.raises(ValueError) as error:
            validate_hook_config(config([*name.split(", "), "value"]))
        assert str(error.value) == f'hookCollections[0].hooks[0].params[0]: YAML splits a type at its comma, so quote it: "{name}"'

    @pytest.mark.parametrize(
        ("params", "hint"),
        [
            (["int", "fd", {"decoder": "fd"}], "i.e. params: [[int, fd, { decoder: ... }]]"),
            (["int", {"decoder": "fd"}], "i.e. params: [[int, { decoder: ... }]]"),
            (["char *", "path", {"maxLength": 5}], "i.e. params: [[char *, path, { maxLength: ... }]]"),
            ([["int", "fd"], "int", {"decoder": "hex"}], "e.g. [int, fd, { decoder: ... }]"),
        ],
    )
    def test_says_that_a_parameter_needs_its_own_brackets(self, params, hint):
        with pytest.raises(ValueError) as error:
            self.validate(self.NATIVE, {"symbol": "f", "params": params})
        assert str(error.value).endswith(f": a parameter with a name or settings needs its own brackets, {hint}")

    @pytest.mark.parametrize(
        ("value", "message"),
        [
            (7, "argFilter: 'argFilter' needs a condition, e.g. argFilter: { equals: 7 }, or 'min' and 'max' instead of 'equals'"),
            ("a b", "argFilter: 'argFilter' needs a condition, e.g. argFilter: { equals: \"a b\" }, or 'startsWith', 'contains' or 'matches' instead of 'equals'"),
            (["a.b", 8], r"argFilter: 'argFilter' takes one condition. For one of several values: argFilter: { matches: '^(a\.b|8)$' }"),
            ({"not": 7}, "argFilter.not: 'not' needs a condition, e.g. not: { equals: 7 }, or 'min' and 'max' instead of 'equals'"),
            ({"startsWith": "a", "contains": "b"}, "argFilter: 'argFilter' takes one condition, not 'startsWith' and 'contains'. Only 'min' and 'max' of an 'argFilter' or a 'returnFilter' can be combined"),
            ({"field": {"forMainFrame": {"equals": True}}}, "argFilter: 'field' is called 'fields', e.g. { fields: { forMainFrame: { equals: true } } }"),
            ({"not": {"field": {"x": {"equals": 1}}}}, "argFilter.not: 'field' is called 'fields', e.g. { fields: { forMainFrame: { equals: true } } }"),
            ({"fields": {"outer": {"field": {"inner": {"equals": 1}}}}}, "argFilter.fields.outer: 'field' is called 'fields', e.g. { fields: { forMainFrame: { equals: true } } }"),
            ({"fields": {"isForMainFrame": True}}, "argFilter.fields.isForMainFrame: 'isForMainFrame' needs a condition, e.g. isForMainFrame: { equals: true }, or 'startsWith', 'contains' or 'matches' instead of 'equals'"),
            ({"fields": ["a"]}, "argFilter.fields: 'fields' in a filter maps each field name to a condition, e.g. fields: { forMainFrame: { equals: true } }"),
        ],
    )
    def test_shows_the_condition_of_a_filter(self, value, message):
        with pytest.raises(ValueError) as error:
            self.validate(self.NATIVE, {"symbol": "f", "params": [["int", "x", {"argFilter": value}]]})
        assert str(error.value) == f"hookCollections[0].hooks[0].params[0][2].{message}"

    def test_validates_fields_conditions_in_arg_and_return_filters(self):
        nested = {"fields": {"isForMainFrame": {"equals": True}, "url": {"fields": {"scheme": {"not": {"equals": "http"}}}}}}
        self.validate(self.JAVA, {"method": "f", "params": [["Object", "req", {"argFilter": nested}]], "returns": {"returnFilter": {"not": nested}}})
        with pytest.raises(ValueError, match="non-empty"):
            self.validate(
                self.JAVA,
                {
                    "method": "f",
                    "params": [["Object", "req", {"argFilter": {"fields": {}}}]],
                },
            )
        with pytest.raises(ValueError, match="'field' is called 'fields'"):
            self.validate(self.JAVA, {"method": "f", "returns": {"returnFilter": {"field": {"ok": {"equals": True}}}}})
        with pytest.raises(ValueError, match="'fields' is only for 'argFilter' and 'returnFilter'"):
            validate_hook_config({"settings": {"callerFilter": {"fields": {"cls": {"equals": "a"}}}}, "hookCollections": [{**self.JAVA, "hooks": ["f"]}]})

    def test_shows_the_condition_of_a_return_filter(self):
        with pytest.raises(ValueError, match=r"returns\[1\].returnFilter: 'returnFilter' needs a condition, e.g. returnFilter: \{ equals: -1 \}"):
            self.validate(self.NATIVE, {"symbol": "f", "returns": ["int", {"returnFilter": -1}]})

    def test_shows_the_condition_of_a_caller_filter_at_every_level(self):
        levels: list[dict[str, Any]] = [{"hookCollections": []}, {"hookCollections": [{**self.NATIVE, "hooks": ["f"]}]}]
        for level in levels:
            target = level["hookCollections"][0] if level["hookCollections"] else level
            target["settings"] = {"callerFilter": "libapp.so"}
            with pytest.raises(ValueError, match=r"settings.callerFilter: 'callerFilter' needs a condition, e.g. callerFilter: \{ equals: libapp.so \}"):
                validate_hook_config(level)

    @pytest.mark.parametrize(
        ("collection", "returns", "message"),
        [
            ("JAVA", "hex", "a decoder is a setting, i.e. returns: { decoder: hex }"),
            ("JAVA", "fields", "a decoder is a setting, i.e. returns: { decoder: fields }"),
            ("JAVA", "constant", "a decoder is a setting, i.e. returns: { decoder: constant }"),
            ("OBJC", "constant", "a decoder is a setting, and 'constant' needs an enum of Apple's here, e.g. returns: { decoder: { constant: { enum: LAPolicy } } }"),
            ("OBJC", "bitmask", "a decoder is a setting, and 'bitmask' needs an enum of Apple's here, e.g. returns: { decoder: { bitmask: { enum: NSDataWritingOptions } } }"),
            ("JAVA", "String", "frooky finds the return type of a method itself, so 'returns' only has settings, e.g. returns: { decoder: hex }"),
            ("JAVA", ["int", {"maxLength": 3}], "frooky finds the return type of a method itself, so 'returns' only has settings, e.g. returns: { maxLength: 3 }"),
            ("JAVA", {"maxStackFrames": 3}, "'maxStackFrames' is a setting of a hook, a hook collection or the file, not possible here"),
            ("NATIVE", {"decoder": "fd"}, "a native hook needs the type of the return value, e.g. returns: [int, { decoder: fd }]"),
            ("NATIVE", {"settings": {"errno": True}}, "a native hook needs the type of the return value, e.g. returns: [int, { errno: true }]"),
        ],
    )
    def test_shows_the_form_of_returns(self, collection, returns, message):
        target = {"NATIVE": {"symbol": "f"}, "OBJC": {"method": "-f"}}.get(collection, {"method": "f"})
        with pytest.raises(ValueError) as error:
            self.validate(getattr(self, collection), {**target, "returns": returns})
        assert str(error.value) == f"hookCollections[0].hooks[0].returns: {message}"

    @pytest.mark.parametrize(
        ("collection", "hook", "message"),
        [
            (NATIVE, {"method": "f"}, "a native hook names its function with 'symbol', not 'method'"),
            (JAVA, {"symbol": "f"}, "'symbol' is only for native hooks: name the method with 'method'"),
            ({"objcClass": "Foo"}, {"-setObject:forKey": None}, "YAML reads a selector that ends with ':' as a key, so quote it: \"-setObject:forKey:\""),
        ],
    )
    def test_shows_how_a_hook_names_its_target(self, collection, hook, message):
        with pytest.raises(ValueError) as error:
            self.validate(collection, hook)
        assert str(error.value) == f"hookCollections[0].hooks[0]: {message}"

    @pytest.mark.parametrize(("decoder", "name"), [("acme/jwt", "acme/jwt"), ({"acme/jwt": {"verify": False}}, "acme/jwt"), ("frooky/hex", "frooky/hex")])
    def test_says_that_a_decoder_name_with_a_slash_is_reserved(self, decoder, name):
        message = f"decoder: '{name}' is no decoder of frooky: a name with '/' is reserved for decoders that frooky doesn't include, which this version doesn't support"
        for collection, hook, path in (
            (self.NATIVE, {"symbol": "f", "params": [["int", "x", {"decoder": decoder}]]}, "params[0][2]"),
            (self.NATIVE, {"symbol": "f", "returns": ["int", {"decoder": decoder}]}, "returns[1]"),
            (self.JAVA, {"method": "f", "returns": {"decoder": decoder}}, "returns"),
        ):
            with pytest.raises(ValueError) as error:
                self.validate(collection, hook)
            assert str(error.value) == f"hookCollections[0].hooks[0].{path}.{message}"

    def test_has_no_decoder_with_a_reserved_name(self):
        definitions = _hook_config_schema()["definitions"]
        named = [definition for name, definition in definitions.items() if "DecoderName" in name and "enum" in definition]
        with_options = [definition for name, definition in definitions.items() if name.startswith(("InputConstantDecoder_", "InputBitmaskDecoder_"))]
        names = {name for definition in named for name in definition["enum"]} | {name for definition in with_options for name in definition["properties"]}
        assert {"hex", "utf16", "constant", "bitmask"} <= names
        assert [name for name in names if not re.fullmatch(r"[A-Za-z][A-Za-z0-9]*", name)] == []

    @pytest.mark.parametrize("decoder", [{"call": "getName"}, {"fields": ["a"], "call": ["getName"]}])
    def test_says_that_a_native_hook_has_no_methods_to_call(self, decoder):
        hook = {"symbol": "f", "params": [["struct point *", "p", {"decoder": decoder}]]}
        with pytest.raises(ValueError) as error:
            validate_hook_config({"hookCollections": [{"module": "libapp.so", "hooks": [hook]}]})
        assert str(error.value).endswith("params[0][2].decoder: 'call' is only for objects, and a value of C has no methods. Use 'fields' for the fields of a struct")

    @pytest.mark.parametrize("decoder", ["constant", "bitmask"])
    def test_needs_the_constants_of_a_decoder_in_native_hooks(self, decoder):
        for hook in ({"params": [["int", "x", {"decoder": decoder}]]}, {"returns": ["int", {"decoder": decoder}]}):
            with pytest.raises(ValueError, match=rf"decoder: '{decoder}' of a native hook needs the names and values, e.g. {{ {decoder}: .* on iOS an enum") as error:
                self.validate(self.NATIVE, {"symbol": "f", **hook})
            assert ";" not in str(error.value)

    @pytest.mark.parametrize("decoder", ["constant", "bitmask"])
    @pytest.mark.parametrize("collection", [{"module": "Security"}, {"objcClass": "Foo"}, {"swiftType": "Foo"}])
    def test_accepts_a_map_and_an_enum_in_native_and_ios_hooks(self, collection, decoder):
        native = "module" in collection
        key = "symbol" if native else "method"
        for value in ({decoder: {"ONE": 1}}, {decoder: {"enum": "LAPolicy"}}, {decoder: {"enum": "URLRequest.CachePolicy"}}):
            returns = ["int", {"decoder": value}] if native else {"decoder": value}
            self.validate(collection, {key: "f", "params": [["int", "x", {"decoder": value}]], "returns": returns})
        if not native:
            self.validate(collection, {key: "f", "params": [["LAPolicy", "x", {"decoder": decoder}]]})
            with pytest.raises(ValueError, match=rf"'{decoder}' needs an enum of Apple's here, as 'returns' has no type"):
                self.validate(collection, {key: "f", "returns": {"decoder": decoder}})

    @pytest.mark.parametrize("collection", [{"javaClass": "Foo"}, {"module": "libc.so"}, {"objcClass": "Foo"}, {"swiftType": "Foo"}])
    def test_accepts_the_shared_decoders_in_every_kind_of_hook(self, collection):
        native = "module" in collection
        for decoder in ("string", "base64", "hex", "sha256", "fields", "elements", {"constant": {"ONE": 1}}, {"bitmask": {"ONE": 1}}, {"fields": ["size", ["mode", "m", {"decoder": "hex"}]]}):
            returns = ["int", {"decoder": decoder}] if native else {"decoder": decoder}
            self.validate(collection, {"symbol" if native else "method": "f", "params": [["Foo", "x", {"decoder": decoder}]], "returns": returns})

    def test_says_which_hooks_take_constants_of_a_class_or_an_enum(self):
        with pytest.raises(ValueError, match="'enum' is only for iOS hooks: a Java hook takes the constants of a class"):
            self.validate(self.JAVA, {"method": "f", "returns": {"decoder": {"constant": {"enum": "LAPolicy"}}}})

    @pytest.mark.parametrize("decoder", ["constant", "bitmask"])
    @pytest.mark.parametrize("collection", [{"module": "Security"}, {"objcClass": "Foo"}, {"swiftType": "Foo"}])
    def test_says_that_the_names_of_a_class_are_only_for_java_hooks(self, collection, decoder):
        native = "module" in collection
        for option, message in (("names", "'names' is only for Java hooks: on iOS, name an enum of Apple's"), ("fields", "'fields' is called 'names' and is only for Java hooks: on iOS, name an enum of Apple's")):
            settings = {"decoder": {decoder: {option: "A_*"}}}
            for values in ({"params": [["int", "x", settings]]}, {"returns": ["int", settings] if native else settings}):
                with pytest.raises(ValueError, match=rf"\.decoder\.{decoder}\.{option}: {message}"):
                    self.validate(collection, {"symbol" if native else "method": "f", **values})

    @pytest.mark.parametrize("options", [{"fields": "A_*"}, {"class": "a.B", "fields": "A_*"}, {"fields": ["A_*"]}])
    @pytest.mark.parametrize(("decoder", "example"), [("constant", '{ constant: { names: "*_MODE" } }'), ("bitmask", '{ bitmask: { names: "FLAG_*" } }')])
    def test_says_that_the_fields_of_constants_are_called_names(self, decoder, example, options):
        settings = {"decoder": {decoder: options}}
        hint = f".decoder.{decoder}: 'fields' is called 'names' here, e.g. {example}"
        for hook, location in (
            ({"params": [["int", "x", settings]]}, "params[0][2]"),
            ({"params": [{"type": "int", "name": "x", "settings": settings}]}, "params[0].settings"),
            ({"returns": settings}, "returns"),
            ({"returns": {"decoder": {"call": [["getMode", settings]]}}}, "returns.decoder.call[0][1]"),
            ({"params": [["a.C", "x", {"decoder": {"fields": [["mode", "m", settings]]}}]]}, "params[0][2].decoder.fields[0][2]"),
        ):
            with pytest.raises(ValueError) as error:
                self.validate(self.JAVA, {"method": "f", **hook})
            assert str(error.value) == f"hookCollections[0].hooks[0].{location}{hint}"
        for entry, location in ((settings, "types.a.C"), ({"decoder": {"fields": [["mode", settings]]}}, "types.a.C.decoder.fields[0][1]")):
            with pytest.raises(ValueError) as error:
                validate_hook_config({"types": {"a.C": entry}, "hookCollections": [{**self.JAVA, "hooks": ["f"]}]})
            assert str(error.value) == f"{location}{hint}"

    def test_says_that_c_types_have_no_names_of_a_class(self):
        settings = {"decoder": {"constant": {"names": "A_*"}}}
        for types in ({"Mode": ["int", settings]}, {"struct request": {"fields": [["int", "mode", settings]]}}):
            with pytest.raises(ValueError, match="'names' is only for Java hooks"):
                validate_hook_config({"types": types, "hookCollections": [{**self.NATIVE, "hooks": ["f"]}]})

    def test_a_wrong_name_in_a_java_hook_is_no_problem_of_its_class(self):
        with pytest.raises(ValueError) as error:
            self.validate(self.JAVA, {"method": "f", "returns": {"decoder": {"constant": {"class": "a.B", "name": "A_*"}}}})
        assert "'name' is unknown, did you mean 'names'?" in str(error.value)
        assert "only for Java hooks" not in str(error.value)

    def test_the_fields_of_decoders_filters_and_structs_keep_their_name(self):
        types = {"struct point": {"fields": [["int", "x"]]}, "a.C": {"decoder": {"fields": ["token"]}}}
        param = ["a.C", "x", {"decoder": {"fields": ["token"]}, "argFilter": {"fields": {"token": {"equals": "a"}}}}]
        validate_hook_config({"types": types, "hookCollections": [{**self.JAVA, "hooks": [{"method": "f", "params": [param], "returns": {"returnFilter": {"fields": {"a": {"equals": 1}}}}}]}]})

    @pytest.mark.parametrize("decoder", ["constant", "bitmask"])
    def test_reads_the_constants_of_a_java_hook_from_its_class(self, decoder):
        for value in (decoder, {decoder: {"names": "FLAG_*"}}, {decoder: {"class": "a.B", "names": "FLAG_*"}}, {decoder: {"ONE": 1}}):
            self.validate(self.JAVA, {"method": "f", "params": [["int", "x", {"decoder": value}]], "returns": {"decoder": value}})

    @pytest.mark.parametrize("decoder", ["constant", "bitmask"])
    def test_rejects_an_empty_map_of_constants(self, decoder):
        value = {"decoder": {decoder: {}}}
        for collection, hook in ((self.JAVA, {"method": "f", "returns": value}), (self.NATIVE, {"symbol": "f", "returns": ["int", value]})):
            with pytest.raises(ValueError, match="non-empty"):
                self.validate(collection, hook)

    @pytest.mark.parametrize("collection", [{"module": "libc.so"}, {"objcClass": "Foo"}])
    def test_accepts_the_constants_of_system_calls_as_an_option(self, collection):
        hook = {"symbol": "f"} if "module" in collection else {"method": "-f::"}
        self.validate(collection, {**hook, "params": [["int", "flags", {"decoder": {"bitmask": "openFlags"}}], ["int", "domain", {"decoder": {"constant": "socketDomain"}}]]})

    @pytest.mark.parametrize(
        ("collection", "decoder", "message"),
        [
            ("NATIVE", "openFlags", "decoder: 'openFlags' are constants, not a decoder of their own, i.e. { decoder: { bitmask: openFlags } }"),
            ("NATIVE", "socketDomain", "decoder: 'socketDomain' are constants, not a decoder of their own, i.e. { decoder: { constant: socketDomain } }"),
            ("NATIVE", {"constant": "openFlags"}, "decoder.constant: 'openFlags' needs 'bitmask', i.e. { bitmask: openFlags }"),
            ("NATIVE", "sockaddr", "decoder: 'sockaddr' is a type, not a decoder. Declare the parameter as `struct sockaddr *`, and frooky shows the address"),
            ("JAVA", {"bitmask": "openFlags"}, "decoder.bitmask: the constants 'openFlags' are only for native and Objective-C hooks"),
            ("JAVA", "openFlags", "decoder: the constants 'openFlags' are only for native and Objective-C hooks"),
        ],
    )
    def test_says_how_to_name_the_constants_of_system_calls(self, collection, decoder, message):
        target = {"symbol": "f"} if collection == "NATIVE" else {"method": "f"}
        with pytest.raises(ValueError) as error:
            self.validate(getattr(self, collection), {**target, "params": [["int", "x", {"decoder": decoder}]]})
        assert str(error.value) == f"hookCollections[0].hooks[0].params[0][2].{message}"

    def test_knows_every_setting_of_a_value(self):
        schema = json.loads((Path(__file__).parents[4] / "frooky" / "frooky-config.schema.json").read_text())

        def resolved(node):
            return resolve_ref(schema, node)

        def settings_in(node):
            return resolved(resolved(node)["properties"]["settings"])["properties"].keys()

        collections = [resolved(c) for c in schema["properties"]["hookCollections"]["items"]["anyOf"]]
        native = next(c for c in collections if "module" in c["properties"])
        hook_forms = [resolved(form) for form in resolved(native["properties"]["hooks"]["items"])["anyOf"]]
        detailed = next(resolved(hook) for form in hook_forms for hook in form.get("anyOf", []))
        forms = [resolved(detailed["properties"]["params"]["items"]), resolved(detailed["properties"]["returns"])]
        settings = {key for form in forms for branch in map(resolved, form["anyOf"]) if "properties" in branch for key in settings_in(branch)}
        assert settings - settings_in(schema) == set(_VALUE_SETTINGS)


class TestRepeatedKeys:
    @pytest.mark.parametrize(
        ("content", "message"),
        [
            ("hookCollections:\n  - module: libc.so\n    hooks:\n      - symbol: open\n        symbol: close\n", r"'symbol' is set twice in the same block, first on line 4\b.*line 5"),
            ("hookCollections:\n  - module: libc.so\n    hooks:\n      - { symbol: open, 'symbol': close }\n", r"'symbol' is set twice .*line 4"),
            ("hookCollections:\n  - module: libc.so\n    hooks: [open]\n    hooks: [close]\n", r"'hooks' is set twice .*line 4"),
            ("settings: { maxLength: 50 }\nsettings: { maxItems: 5 }\nhookCollections:\n  - module: libc.so\n    hooks: [open]\n", r"'settings' is set twice .*line 2"),
        ],
    )
    def test_rejects_a_key_that_is_set_twice_in_a_block(self, tmp_path, content, message):
        hook_file = tmp_path / "hooks.yaml"
        hook_file.write_text(content)

        with pytest.raises(ValueError, match=r"(?s)hooks\.yaml: " + message):
            load_hook_config(hook_file)

    def test_accepts_the_same_key_in_different_blocks(self, tmp_path):
        hook_file = tmp_path / "hooks.yaml"
        hook_file.write_text("hookCollections:\n  - module: libc.so\n    hooks:\n      - symbol: open\n      - symbol: close\n  - module: libc.so\n    hooks: [read]\n")

        collections = load_hook_config(hook_file)["hookCollections"]
        assert [collection["hooks"] for collection in collections] == [[{"symbol": "open"}, {"symbol": "close"}], ["read"]]


class TestHookFileLimits:
    VALID = "hookCollections:\n  - javaClass: a.B\n    hooks: [m]\n"

    def test_rejects_nesting_that_the_parser_accepts(self, tmp_path):
        hook_file = tmp_path / "hooks.yaml"
        hook_file.write_text("metadata: " + "[" * 200 + "]" * 200 + "\n" + self.VALID)

        with pytest.raises(ValueError, match="nested too deeply"):
            load_hook_config(hook_file)

    def test_rejects_an_alias(self, tmp_path):
        hook_file = tmp_path / "hooks.yaml"
        lines = ["metadata:", "  name: n", '  x0: &x0 ["a", "a", "a", "a", "a", "a", "a", "a", "a", "a"]']
        lines += [f"  x{i}: &x{i} [{', '.join([f'*x{i - 1}'] * 10)}]" for i in range(1, 9)]
        hook_file.write_text("\n".join(lines) + "\n" + self.VALID)

        with pytest.raises(ValueError, match=r"repeated with an alias \(\*name\)"):
            load_hook_config(hook_file)

    def test_rejects_an_alias_of_itself(self, tmp_path):
        hook_file = tmp_path / "hooks.yaml"
        hook_file.write_text("metadata: &a\n  name: n\n  self: *a\n" + self.VALID)

        with pytest.raises(ValueError, match="alias"):
            load_hook_config(hook_file)

    def test_rejects_a_merge_key(self, tmp_path):
        hook_file = tmp_path / "hooks.yaml"
        hook_file.write_text("metadata:\n  a: &a {name: n}\n  b:\n    <<: *a\n" + self.VALID)

        with pytest.raises(ValueError, match="alias"):
            load_hook_config(hook_file)

    def test_reads_an_anchor_without_alias(self, tmp_path):
        hook_file = tmp_path / "hooks.yaml"
        hook_file.write_text("metadata: &m\n  name: n\n" + self.VALID)

        assert load_hook_config(hook_file)["metadata"] == {"name": "n"}

    def test_rejects_a_file_larger_than_the_limit(self, tmp_path, monkeypatch):
        monkeypatch.setattr("frooky.runner.config.MAX_HOOK_FILE_CHARS", len(self.VALID) - 1)
        hook_file = tmp_path / "hooks.yaml"
        hook_file.write_text(self.VALID)

        with pytest.raises(ValueError, match="larger than"):
            load_hook_config(hook_file)

    @pytest.mark.parametrize(
        "collection",
        [
            {"javaClass": "a.B\x1bc", "hooks": ["m"]},
            {"module": "lib\x1b]52;c;ZXZpbA==\x07.so", "hooks": ["open"]},
            {"module": "libc.so", "hooks": [{"symbol": "open\x9b2J"}]},
        ],
    )
    def test_rejects_control_characters_in_names(self, collection):
        with pytest.raises(ValueError):
            validate_hook_config({"hookCollections": [collection]})

    def test_objc_method_pattern_is_linear(self):
        import time

        start = time.monotonic()
        with pytest.raises(ValueError):
            validate_hook_config({"hookCollections": [{"objcClass": "NSObject", "hooks": [" " * 100_000 + "!"]}]})
        assert time.monotonic() - start < 2
