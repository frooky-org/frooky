import json

import pytest

from frooky.runner.minimal import minimal_event, minimize_ndjson
from frooky.runner.output import OutputWriter

COMMON = {"id": "1", "timestamp": "2026-12-18T00:00:00.000Z", "objectId": "c437358"}


class TestMinimalEvent:
    def test_java_event(self):
        event = {
            **COMMON,
            "type": "call",
            "kind": "java",
            "javaClass": "a.B",
            "method": "run",
            "methodType": "instance",
            "objectClass": "a.Child",
            "argsIn": [{"type": "int", "name": "count", "value": 1}, {"type": "java.util.Set", "objectClass": "java.util.HashSet", "value": []}],
            "returnValue": {"type": "java.lang.String", "value": "done"},
            "stackTrace": {"java": ["a.B.run (B.kt:1)"]},
        }

        assert minimal_event(event) == {
            "javaClass": "a.B",
            "method": "run",
            "objectId": "c437358",
            "objectClass": "a.Child",
            "argsIn": [{"type": "int", "name": "count", "value": 1}, {"type": "java.util.Set", "objectClass": "java.util.HashSet", "value": []}],
            "returnValue": {"type": "java.lang.String", "value": "done"},
            "stackTrace": {"java": ["a.B.run (B.kt:1)"]},
        }

    @pytest.mark.parametrize("function", [{"symbol": "open"}, {"offset": "0x1a2b4"}])
    def test_native_event(self, function):
        event = {"id": "1", "timestamp": "2026-12-18T00:00:00.000Z", "type": "call", "kind": "native", "module": "libc.so", **function, "address": "0x7f", "argsOut": [{"type": "int *", "name": "n", "value": 2}]}

        assert minimal_event(event) == {"module": "libc.so", **function, "argsOut": [{"type": "int *", "name": "n", "value": 2}]}

    def test_objc_event(self):
        event = {**COMMON, "objectClass": "App.Defaults", "type": "call", "kind": "objc", "objcClass": "NSUserDefaults", "method": "-synchronize"}

        assert minimal_event(event) == {"objcClass": "NSUserDefaults", "method": "-synchronize", "objectId": "c437358", "objectClass": "App.Defaults"}

    def test_swift_event_has_no_mangled_symbol(self):
        event = {**COMMON, "type": "call", "kind": "swift", "swiftType": "App.Test", "swiftKind": "class", "method": "run()", "methodType": "instance", "symbol": "$s3App"}

        assert minimal_event(event) == {"swiftType": "App.Test", "method": "run()", "objectId": "c437358"}

    @pytest.mark.parametrize("function", [{"kind": "java", "javaClass": "a.B"}, {"kind": "native", "module": "libc.so", "symbol": "f"}])
    def test_keeps_the_object_id_of_decoded_objects(self, function):
        key = {"type": "java.security.Key", "name": "key", "value": "javax.crypto.spec.SecretKeySpec", "objectId": "1f2e3d4"}
        nested = {"type": "java.util.List", "value": [{"type": "a.B", "value": "a.B", "objectId": "1f2e3d4"}]}
        event = {**function, "argsIn": [key, nested], "argsOut": [key], "returnValue": {"type": "a.B", "value": "a.B", "objectId": "c437358"}}

        assert minimal_event(event) == {name: value for name, value in event.items() if name != "kind"}

    def test_keeps_the_original_value_and_errno(self):
        errno = {"number": 2, "name": "ENOENT", "message": "No such file or directory"}
        event = {"module": "libc.so", "symbol": "open", "argsIn": [{"type": "int", "originalValue": 42, "value": 7}], "returnValue": {"type": "int", "originalValue": 3, "value": -1, "errno": errno}}

        assert minimal_event(event) == event

    def test_keeps_exception(self):
        assert minimal_event({**COMMON, "javaClass": "a.B", "exception": {"type": "a.Error", "value": "x"}}) == {"javaClass": "a.B", "objectId": "c437358", "exception": {"type": "a.Error", "value": "x"}}

    @pytest.mark.parametrize("value", [None, "", [], {}, 0, {"type": "NSString", "value": "x"}, {"objectId": "x"}])
    def test_keeps_decoded_values_unchanged(self, value):
        event = {"argsIn": [{"type": "id", "value": value}], "returnValue": {"type": "id", "value": value}}

        assert minimal_event(event) == event


class TestMinimizeNdjson:
    @pytest.mark.parametrize("value", ["📱", "a\u2028b", "line\nbreak", "\ud83d"])
    def test_keeps_one_encodable_event_per_line(self, value):
        line = json.dumps({"id": "1", "type": "call", "returnValue": {"type": "S", "value": value}}, ensure_ascii=value == "\ud83d")

        lines = minimize_ndjson(f"{line}\n{line}\n").encode("utf-8").split(b"\n")

        assert [json.loads(text) for text in lines] == [{"returnValue": {"type": "S", "value": value}}] * 2

    def test_keeps_all_digits_of_a_number(self):
        event = '"method":"f","returnValue":{"type":"float","value":3.140000104904175}}'

        assert minimize_ndjson(f'{{"id":"1","type":"call",{event}') == f"{{{event}"

    def test_keeps_a_line_that_is_not_json(self):
        assert minimize_ndjson('{broken\n{"id":"1","type":"call","method":"run"}') == '{broken\n{"method":"run"}'

    def test_leaves_out_the_records_that_are_no_calls(self):
        hook = '{"id":"1","type":"hook","state":"hooked","kind":"java","javaClass":"a.B","method":"run"}'
        call = '{"id":"2","type":"call","kind":"java","hookFiles":["a.yaml"],"javaClass":"a.B","method":"run"}'

        assert minimize_ndjson(f'{hook}\n{call}\n{{"id":"3","type":"session-end"}}') == '{"javaClass":"a.B","method":"run"}'


def test_output_writer_writes_minimal_events(tmp_path):
    writer = OutputWriter(tmp_path / "out.json", minimal=True)

    writer.append('{"id":"0","type":"session-start"}')
    writer.append('{"id":"1","type":"call","method":"a"}\n{"id":"2","type":"call","method":"b"}')
    writer.append('{"id":"3","type":"call","method":"c"}\n')

    assert writer.output_path.read_text(encoding="utf-8") == '{"method":"a"}\n{"method":"b"}\n{"method":"c"}\n'
