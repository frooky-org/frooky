from __future__ import annotations

import json
import re
from pathlib import Path

import pytest
from jsonschema import Draft7Validator, ValidationError

from frooky.runner import RunnerOptions
from frooky.runner.output import OutputWriter
from frooky.runner.session_records import hook_file, session_end, session_start

REPO_ROOT = Path(__file__).resolve().parents[3]
OUTPUT_NDJSON_SCHEMA_PATH = REPO_ROOT / "docs" / "schema" / "frooky-output-ndjson.schema.json"
OUTPUT_JSON_SCHEMA_PATH = REPO_ROOT / "docs" / "schema" / "frooky-output-json.schema.json"
OUTPUT_DOC_PATH = REPO_ROOT / "docs" / "output.md"


@pytest.fixture(scope="module")
def record_validator() -> Draft7Validator:
    schema = json.loads(OUTPUT_NDJSON_SCHEMA_PATH.read_text(encoding="utf-8"))
    Draft7Validator.check_schema(schema)
    return Draft7Validator(schema)


@pytest.fixture(scope="module")
def array_validator() -> Draft7Validator:
    schema = json.loads(OUTPUT_JSON_SCHEMA_PATH.read_text(encoding="utf-8"))
    Draft7Validator.check_schema(schema)
    return Draft7Validator(schema)


def _options(**overrides) -> RunnerOptions:
    return RunnerOptions(**{"hook_paths": [], "output_path": Path("out.ndjson"), **overrides})


def _parse_json_blocks(markdown: str) -> list[object]:
    decoder = json.JSONDecoder()
    values: list[object] = []
    for block in re.findall(r"```json\n(.*?)\n```", markdown, flags=re.DOTALL):
        text = block.strip()
        index = 0
        while index < len(text):
            value, index = decoder.raw_decode(text, index)
            values.append(value)
            while index < len(text) and text[index].isspace():
                index += 1
    return values


class TestOutputSchemaOnDocsExamples:
    def test_validates_all_full_record_examples_in_output_docs(self, record_validator: Draft7Validator):
        parsed_blocks = _parse_json_blocks(OUTPUT_DOC_PATH.read_text(encoding="utf-8"))
        full_records = [item for item in parsed_blocks if isinstance(item, dict) and "id" in item and "type" in item]

        assert {record["type"] for record in full_records} == {"session-start", "hook-file", "hook", "call", "session-end"}
        assert {record["kind"] for record in full_records if record["type"] == "call"} == {"java", "native", "objc", "swift"}
        for record in full_records:
            record_validator.validate(record)

    def test_validates_decoded_value_snippets_in_output_docs(self, record_validator: Draft7Validator):
        schema = record_validator.schema
        assert isinstance(schema, dict)
        value_validator = Draft7Validator(
            {
                "$schema": schema["$schema"],
                "$ref": "#/definitions/DecodedReturnValue",
                "definitions": schema["definitions"],
            }
        )
        parsed_blocks = _parse_json_blocks(OUTPUT_DOC_PATH.read_text(encoding="utf-8"))
        snippets = [item for item in parsed_blocks if isinstance(item, dict) and "type" in item and "id" not in item]

        assert len(snippets) >= 5
        for snippet in snippets:
            value_validator.validate(snippet)

    def test_does_not_accept_minimal_output_records(self, record_validator: Draft7Validator, array_validator: Draft7Validator):
        minimal = {
            "javaClass": "org.owasp.mastestapp.MastgTest",
            "method": "receiveString",
            "argsIn": [{"type": "java.lang.String", "name": "receivedString", "value": "hello"}],
        }
        assert not record_validator.is_valid(minimal)
        assert not array_validator.is_valid([minimal])


class TestOutputSchemaOnHostRecords:
    def test_validates_session_start_hook_file_and_session_end_in_ndjson_and_json_modes(
        self,
        tmp_path: Path,
        record_validator: Draft7Validator,
        array_validator: Draft7Validator,
    ):
        hooks = [
            {
                "hookFile": "rule-java",
                "kind": "java",
                "javaClass": "javax.crypto.Cipher",
                "method": "getInstance",
                "methodType": "static",
                "params": ["java.lang.String"],
                "state": "hooked",
                "recorded": 2,
                "filtered": 1,
            },
            {
                "hookFile": "rule-native",
                "kind": "native",
                "module": "libc.so",
                "symbol": "open",
                "address": "0x7f001000",
                "state": "hooked",
                "recorded": 1,
                "filtered": 0,
            },
            {
                "hookFile": "rule-offset",
                "kind": "native",
                "module": "libapp.so",
                "offset": "0x1234",
                "state": "waiting",
                "recorded": 0,
                "filtered": 0,
                "waitsFor": "libapp.so",
            },
            {
                "hookFile": "rule-objc",
                "kind": "objc",
                "objcClass": "NSUserDefaults",
                "method": "-setObject:forKey:",
                "state": "hooked",
                "recorded": 3,
                "filtered": 0,
            },
            {
                "hookFile": "rule-swift",
                "kind": "swift",
                "swiftType": "MyApp.Vault",
                "method": "open(_:)",
                "state": "skipped",
                "recorded": 0,
                "filtered": 0,
                "reason": "unsupported filter",
            },
        ]
        lines = [
            session_start(_options(runtime="v8"), {"name": "Pixel 9", "platform": "Android", "os": "16", "arch": "arm64"}, {"identifier": "com.example.app", "pid": 42, "spawned": True}, "17.32.3"),
            hook_file("loaded", "rules/ecb.yaml", {"metadata": {"id": "rule-java", "severity": "high", "tags": ["CWE-327"], "custom": {"cwe": 327}}}, "a" * 64),
            hook_file("reloaded", "rules/plain.yaml", {}, None),
            json.dumps(
                {
                    "id": "5bb918da-6dbf-4bad-9db9-5b9cd7f7bbfb",
                    "timestamp": "2026-12-25T08:00:00.000Z",
                    "type": "hook",
                    "state": "removed",
                    "hookFile": "rule-java",
                    "kind": "java",
                    "javaClass": "javax.crypto.*",
                    "method": "*",
                }
            ),
            json.dumps(
                {
                    "id": "8309092a-850c-4951-92b6-3440447440d0",
                    "timestamp": "2026-12-25T08:00:01.000Z",
                    "type": "call",
                    "kind": "native",
                    "hookFiles": ["rule-native"],
                    "module": "libc.so",
                    "symbol": "open",
                    "address": "0x7f001000",
                    "argsIn": [{"type": "const char *", "name": "path", "value": {"nested": [1, True, None, "9223372036854775807"]}}],
                    "returnValue": {"type": "int", "originalValue": -1, "value": 3, "errno": None},
                    "stackTrace": {"java": [], "native": [], "skipped": "linker-busy"},
                }
            ),
            session_end("user-interrupt", None, 1.25, hooks),
        ]

        ndjson_path = tmp_path / "output.ndjson"
        with OutputWriter(ndjson_path, output_format="ndjson") as writer:
            writer.truncate()
            writer.append("\n".join(lines))
        for raw in ndjson_path.read_text(encoding="utf-8").splitlines():
            record_validator.validate(json.loads(raw))

        json_path = tmp_path / "output.json"
        with OutputWriter(json_path, output_format="json") as writer:
            writer.truncate()
            assert array_validator.is_valid(json.loads(json_path.read_text(encoding="utf-8")))
            writer.append("\n".join(lines))
        array_validator.validate(json.loads(json_path.read_text(encoding="utf-8")))


class TestOutputSchemaConstraints:
    @pytest.mark.parametrize(
        "target",
        [
            {"kind": "java", "javaClass": "com.example.TokenStore", "method": "save", "methodType": "instance"},
            {"kind": "objc", "objcClass": "NSURLSessionDelegate", "method": "-URLSession:didBecomeInvalidWithError:"},
            {"kind": "swift", "swiftType": "MyApp.TokenStore", "swiftKind": "protocol", "method": "save()", "methodType": "instance"},
        ],
        ids=lambda target: target["kind"],
    )
    def test_only_a_hook_names_the_class_that_has_the_code(self, record_validator: Draft7Validator, target: dict):
        record = {"id": "0929f0ce-2701-429e-aa19-30bd99c272db", "timestamp": "2026-12-25T08:00:00.000Z", **target}
        call, hook = {**record, "type": "call"}, {**record, "type": "hook", "state": "hooked"}
        summary = json.loads(session_end("user-interrupt", None, 1.25, [{**target, "state": "hooked", "recorded": 1, "filtered": 0, "implementingClass": "TokenFile"}]))

        assert [record_validator.is_valid({**call, field: "TokenFile"}) for field in ("objectClass", "implementingClass", "declaringClass")] == [True, False, False]
        assert [record_validator.is_valid({**hook, field: "TokenFile"}) for field in ("objectClass", "implementingClass", "declaringClass")] == [False, True, False]
        record_validator.validate(summary)

    def test_rejects_call_with_both_return_value_and_exception(self, record_validator: Draft7Validator):
        call = {
            "id": "0929f0ce-2701-429e-aa19-30bd99c272db",
            "timestamp": "2026-12-25T08:00:00.000Z",
            "type": "call",
            "kind": "java",
            "javaClass": "com.example.App",
            "method": "run",
            "methodType": "instance",
            "returnValue": {"type": "int", "value": 1},
            "exception": {"type": "java.lang.RuntimeException", "value": "boom"},
        }
        with pytest.raises(ValidationError):
            record_validator.validate(call)

    @pytest.mark.parametrize("extra", [{}, {"symbol": "open", "offset": "0x10"}])
    def test_requires_exactly_one_of_symbol_or_offset_on_native_records(self, record_validator: Draft7Validator, extra: dict):
        call = {
            "id": "8309092a-850c-4951-92b6-3440447440d0",
            "timestamp": "2026-12-25T08:00:00.000Z",
            "type": "call",
            "kind": "native",
            "module": "libc.so",
            "address": "0x1000",
            **extra,
        }
        with pytest.raises(ValidationError):
            record_validator.validate(call)

    def test_rejects_unknown_envelope_properties(self, record_validator: Draft7Validator):
        start = json.loads(session_start(_options()))
        with pytest.raises(ValidationError):
            record_validator.validate({**start, "unexpected": True})
