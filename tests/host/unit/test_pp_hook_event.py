import time
from collections.abc import Iterable

import pytest
from rich.text import Text

from frooky.palette import EVENT_BORDER_STYLE, EVENT_JAVA_STYLE, EVENT_NATIVE_STYLE, EVENT_OBJC_STYLE, EVENT_SWIFT_STYLE
from frooky.pp_hook_event import _local_time, _unwrap, format_hook_event


class TestUnwrap:
    def test_unwraps_a_typed_value(self):
        assert _unwrap({"type": "String", "value": "hi"}) == "hi"

    def test_unwraps_a_typed_value_in_another_one(self):
        nested = {"type": "Object", "value": {"type": "String", "value": "hi"}}
        assert _unwrap(nested) == "hi"

    def test_passes_through_plain_scalars(self):
        assert _unwrap("hi") == "hi"
        assert _unwrap(42) == 42
        assert _unwrap(None) is None

    def test_walks_plain_dict_fields_recursively(self):
        value = {"flags": {"type": "int", "value": 1}, "label": "plain"}
        assert _unwrap(value) == {"flags": 1, "label": "plain"}

    def test_walks_lists_recursively(self):
        assert _unwrap([]) == []
        assert _unwrap([{"type": "String", "value": "a"}, {"type": "String", "value": None}, None, "b"]) == ["a", None, None, "b"]

    @pytest.mark.parametrize(
        "value",
        [
            {"name": "Authorization", "value": "Bearer abc"},
            {"value": 5},
            {"type": "String"},
            {"type": "String", "name": "x", "value": "hi"},
            {"value": "Session", "objectId": "75da55a"},
            {"type": 3, "value": 5},
        ],
    )
    def test_keeps_the_fields_of_an_object(self, value):
        assert _unwrap(value) == value
        assert _unwrap({"type": "Object", "value": [value]}) == [value]


class TestFormatHookEvent:
    def test_java_hook_prints_class_method_args_return_and_stack(self):
        hook = {
            "type": "call",
            "kind": "java",
            "timestamp": "2026-01-01T00:00:00Z",
            "javaClass": "com.example.Foo",
            "method": "bar",
            "methodType": "static",
            "argsIn": [{"type": "String", "name": "x", "value": {"type": "String", "value": "hi"}}],
            "returnValue": {"type": "void"},
            "stackTrace": {"java": ["frame1", "frame2"]},
        }

        out = "\n".join(_plain(format_hook_event(hook)))
        assert "java (static)" in out
        assert str(_local_time("2026-01-01T00:00:00Z")) in out
        assert "com.example.Foo" in out
        assert "bar(String x)" in out
        assert "'hi'" in out
        assert "void" in out
        assert "frame1" in out
        assert "frame2" in out

    def test_set_value_prints_the_original_value_and_what_the_app_got(self):
        hook = {
            "type": "call",
            "kind": "java",
            "timestamp": "t",
            "javaClass": "com.example.Foo",
            "method": "bar",
            "argsIn": [{"type": "int", "name": "flags", "originalValue": 42, "value": 7}],
            "returnValue": {"type": "boolean", "originalValue": True, "value": False},
        }

        out = "\n".join(_plain(format_hook_event(hook)))
        assert "42" in out
        assert "set: 7" in out
        assert "True" in out
        assert "set: False" in out

    def test_set_value_of_null_is_printed(self):
        hook = {
            "type": "call",
            "kind": "java",
            "timestamp": "t",
            "javaClass": "com.example.Foo",
            "method": "bar",
            "argsIn": [{"type": "java.lang.String", "name": "text", "originalValue": "secret", "value": None}],
        }

        out = "\n".join(_plain(format_hook_event(hook)))
        assert "'secret'" in out
        assert "set: None" in out

    def test_set_value_in_place_of_null_is_printed(self):
        hook = {"type": "call", "kind": "java", "javaClass": "a.B", "method": "f", "argsIn": [{"type": "String", "originalValue": None, "value": "x"}]}

        assert "│       set: 'x'" in _plain(format_hook_event(hook))

    def test_native_hook_prints_module_and_symbol(self):
        hook = {
            "type": "call",
            "kind": "native",
            "timestamp": "t",
            "module": "libc.so",
            "symbol": "strcpy",
            "argsIn": [],
        }

        out = "\n".join(_plain(format_hook_event(hook)))
        assert "native" in out
        assert "libc.so" in out
        assert "strcpy()" in out

    def test_native_hook_by_module_offset_prints_the_offset(self):
        hook = {"type": "call", "kind": "native", "timestamp": "t", "module": "libfoo.so", "offset": "0x1a2b4", "argsIn": []}

        out = "\n".join(_plain(format_hook_event(hook)))
        assert "libfoo.so" in out
        assert "0x1a2b4()" in out

    def test_native_hook_prints_the_address_below_the_function(self):
        hook = {
            "type": "call",
            "kind": "native",
            "timestamp": "t",
            "module": "libc.so",
            "symbol": "open",
            "address": "0x7b3c2a1f40",
            "argsIn": [],
        }

        lines = _plain(format_hook_event(hook))

        assert lines[3:5] == ["│ function:     open()", "│ address:      0x7b3c2a1f40"]

    def test_java_hook_prints_object_id_below_the_method(self):
        hook = {
            "type": "call",
            "kind": "java",
            "timestamp": "t",
            "javaClass": "org.owasp.mastestapp.MastgTest",
            "method": "receiveString",
            "methodType": "instance",
            "objectId": "c437358",
            "argsIn": [],
        }

        lines = _plain(format_hook_event(hook))
        of_a_subclass = _plain(format_hook_event({**hook, "objectClass": "org.owasp.mastestapp.MastgChild"}))

        assert lines[3:5] == ["│ method:       receiveString()", "│ objectId:     c437358"]
        assert "objectClass:" not in "\n".join(lines)
        assert of_a_subclass[4:6] == ["│ objectId:     c437358", "│ objectClass:  org.owasp.mastestapp.MastgChild"]

    def test_inherited_method_prints_the_declaring_class_below_the_hooked_class(self):
        hook = {
            "type": "call",
            "kind": "java",
            "timestamp": "t",
            "javaClass": "org.owasp.mastestapp.Headers",
            "declaringClass": "java.util.HashMap",
            "method": "put",
            "argsIn": [],
        }

        lines = _plain(format_hook_event(hook))

        assert lines[2:5] == ["│ class:        org.owasp.mastestapp.Headers", "│ declared in:  java.util.HashMap", "│ method:       put()"]

    def test_call_that_threw_prints_its_exception_and_no_return_value(self):
        hook = {
            "type": "call",
            "kind": "java",
            "timestamp": "t",
            "javaClass": "java.lang.Class",
            "method": "forName",
            "argsIn": [{"type": "java.lang.String", "value": "com.example.Missing"}],
            "exception": {"type": "java.lang.ClassNotFoundException", "value": "com.example.Missing"},
        }

        out = "\n".join(_plain(format_hook_event(hook)))

        assert "│ throws:       java.lang.ClassNotFoundException: com.example.Missing" in out
        assert "returns" not in out

    def test_method_of_the_hooked_class_prints_no_declaring_class(self):
        hook = {"type": "call", "kind": "java", "timestamp": "t", "javaClass": "C", "method": "m", "argsIn": []}

        assert "declared in:" not in "\n".join(_plain(format_hook_event(hook)))

    def test_hook_without_address_and_object_id_prints_neither(self):
        hook = {"type": "call", "kind": "java", "timestamp": "t", "javaClass": "C", "method": "m", "argsIn": []}

        out = "\n".join(_plain(format_hook_event(hook)))

        assert "address:" not in out
        assert "objectId:" not in out

    def test_return_value_with_data_is_printed(self):
        hook = {
            "type": "call",
            "kind": "native",
            "module": "libc.so",
            "symbol": "strcpy",
            "returnValue": {"type": "int", "value": {"type": "int", "value": 0}},
        }

        out = "\n".join(_plain(format_hook_event(hook)))
        assert "returns" in out
        assert "int" in out

    def test_errno_of_a_failed_call_is_printed_below_the_return_value(self):
        errno = {"number": 2, "name": "ENOENT", "message": "No such file or directory"}
        hook = {"type": "call", "kind": "native", "module": "libc.so", "symbol": "unlink", "returnValue": {"type": "int", "value": -1, "errno": errno}}

        lines = _plain(format_hook_event(hook))

        start = lines.index("│ returns:")
        assert lines[start + 1 : start + 4] == ["│     int", "│       -1", "│       errno: ENOENT (No such file or directory)"]

    def test_object_id_of_a_decoded_object_is_printed_below_its_class(self):
        key = {"type": "java.security.Key", "name": "key", "value": "javax.crypto.spec.SecretKeySpec", "objectId": "1f2e3d4"}
        hook = {"type": "call", "kind": "java", "javaClass": "C", "method": "m", "argsIn": [key], "returnValue": {"type": "C", "value": "C", "objectId": "c437358"}}

        lines = _plain(format_hook_event(hook))

        start = lines.index("│ arguments in:")
        assert lines[start + 1 : start + 4] == ["│     java.security.Key key", "│       'javax.crypto.spec.SecretKeySpec'", "│       objectId: 1f2e3d4"]
        assert lines[lines.index("│ returns:") + 1 :][:3] == ["│     C", "│       'C'", "│       objectId: c437358"]

    def test_errno_without_a_name_is_printed_as_its_number(self):
        errno = {"number": 9999, "name": None, "message": "Unknown error 9999"}
        hook = {"type": "call", "kind": "native", "module": "libc.so", "symbol": "f", "returnValue": {"type": "int", "value": -1, "errno": errno}}

        assert "│       errno: 9999 (Unknown error 9999)" in _plain(format_hook_event(hook))

    def test_hook_without_optional_fields_does_not_crash(self):
        hook = {"type": "call", "kind": "native", "module": "libc.so", "symbol": "strcpy"}

        out = "\n".join(_plain(format_hook_event(hook)))
        assert "libc.so" in out
        assert "strcpy()" in out

    def test_long_string_is_wrapped_as_a_single_repr(self):
        value = "a b\r" + "x" * 300
        hook = {
            "type": "call",
            "kind": "native",
            "module": "libc.so",
            "symbol": "read",
            "argsIn": [{"type": "void *", "name": "buf", "value": value}],
        }

        lines = _plain(format_hook_event(hook, width=80))

        value_lines = lines[lines.index("│     void * buf") + 1 : -1]
        assert all(len(line) <= 79 for line in value_lines)
        assert value_lines[0].startswith("│       'a b")
        assert "".join(line[2:].strip() for line in value_lines) == repr(value)

    def test_arguments_are_a_list_of_type_and_name_with_the_value_below(self):
        hook = {
            "type": "call",
            "kind": "native",
            "module": "libc.so",
            "symbol": "write",
            "argsIn": [
                {"type": "int", "value": "74"},
                {"type": "const void *", "name": "buf", "value": "...."},
            ],
            "argsOut": [{"type": "const void *", "name": "buf", "value": "done"}],
            "returnValue": {"type": "ssize_t", "value": "4"},
        }

        lines = _plain(format_hook_event(hook))

        start = lines.index("│ arguments in:")
        assert lines[start : start + 5] == [
            "│ arguments in:",
            "│     int",
            "│       '74'",
            "│     const void * buf",
            "│       '....'",
        ]
        out_start = lines.index("│ arguments out:")
        assert lines[out_start + 1 : out_start + 3] == ["│     const void * buf", "│       'done'"]
        ret_start = lines.index("│ returns:")
        assert lines[ret_start + 1 : ret_start + 3] == ["│     ssize_t", "│       4"]

    @pytest.mark.parametrize("value", [0, False, "", [], {}])
    def test_empty_value_has_a_line(self, value):
        hook = {"type": "call", "kind": "java", "javaClass": "a.B", "method": "f", "argsIn": [{"type": "Object", "value": value}]}

        lines = _plain(format_hook_event(hook))

        assert lines[lines.index("│     Object") + 1] == f"│       {value!r}"

    def test_void_return_has_no_value_line(self):
        hook = {"type": "call", "kind": "java", "javaClass": "C", "method": "m", "returnValue": {"type": "void"}}

        lines = _plain(format_hook_event(hook))

        assert lines[lines.index("│ returns:") + 1 :] == ["│     void", lines[-1]]

    def test_labelled_fields_have_the_colon_after_the_key_and_aligned_values(self):
        hook = {
            "type": "call",
            "kind": "native",
            "timestamp": "t",
            "module": "libc.so",
            "symbol": "close",
            "argsIn": [{"type": "int", "name": "fd"}],
            "stackTrace": {"java": ["frame1", "frame2"]},
        }

        lines = _plain(format_hook_event(hook))

        assert lines[1:4] == ["│ time:         t", "│ module:       libc.so", "│ function:     close(int fd)"]
        assert lines[-3:-1] == ["│ stack trace:  frame1", "│               frame2"]

    def test_values_start_at_the_same_column_regardless_of_type_length(self):
        long_type = "java.security.spec.AlgorithmParameterSpec"
        hook = {
            "type": "call",
            "kind": "java",
            "javaClass": "C",
            "method": "m",
            "argsIn": [{"type": long_type, "name": "p", "value": {"a": 1, "b": 2}}, {"type": "int", "name": "n", "value": 3}],
        }

        lines = _plain(format_hook_event(hook, width=60))

        assert lines[lines.index(f"│     {long_type} p") + 1] == "│       {'a': 1, 'b': 2}"
        assert lines[lines.index("│     int n") + 1] == "│       3"

    def test_no_line_is_wider_than_the_box(self):
        hook = {
            "type": "call",
            "kind": "java",
            "javaClass": "c" * 200,
            "method": "m",
            "argsIn": [{"type": "t" * 100, "name": "n" * 100, "value": {"k": "v" * 300}}],
            "stackTrace": {"java": ["f" * 300]},
        }

        for line in _plain(format_hook_event(hook, width=60)):
            assert len(line) <= 60

    def test_dict_stack_trace_with_java_and_native_prints_both_sections(self):
        hook = {
            "type": "call",
            "kind": "native",
            "timestamp": "t",
            "module": "libc.so",
            "symbol": "open",
            "stackTrace": {
                "java": ["java_frame1", "java_frame2"],
                "native": ["native_frame1"],
            },
        }

        lines = _plain(format_hook_event(hook))
        assert "│ java stack:   java_frame1" in lines
        assert "│               java_frame2" in lines
        assert "│ native stack: native_frame1" in lines

    def test_dict_stack_trace_with_only_java_prints_stack_trace(self):
        hook = {
            "type": "call",
            "kind": "java",
            "timestamp": "t",
            "javaClass": "C",
            "method": "m",
            "stackTrace": {
                "java": ["frame1"],
                "native": [],
            },
        }

        lines = _plain(format_hook_event(hook))
        assert "│ stack trace:  frame1" in lines
        assert not any("native stack" in line for line in lines)

    def test_dict_stack_trace_skipped_prints_reason(self):
        hook = {
            "type": "call",
            "kind": "native",
            "timestamp": "t",
            "module": "libc.so",
            "symbol": "open",
            "stackTrace": {
                "java": [],
                "native": ["native_frame1"],
                "skipped": "before-ready",
            },
        }

        lines = _plain(format_hook_event(hook))
        assert "│ native stack: native_frame1" in lines
        assert "│ stack skipped: before-ready" in lines

    def test_dict_stack_trace_without_frames_prints_why(self):
        hook = {"type": "call", "kind": "native", "timestamp": "t", "module": "libc.so", "symbol": "open", "stackTrace": {"java": [], "native": [], "skipped": "signal-stack"}}

        lines = _plain(format_hook_event(hook))
        assert "│ stack skipped: signal-stack" in lines
        assert not any("native stack" in line or "stack trace" in line for line in lines)

    def test_dict_stack_trace_empty_does_not_print_stack(self):
        hook = {
            "type": "call",
            "kind": "native",
            "timestamp": "t",
            "module": "libc.so",
            "symbol": "open",
            "stackTrace": {
                "java": [],
                "native": [],
            },
        }

        lines = _plain(format_hook_event(hook))
        assert not any("stack" in line for line in lines)

    def test_java_instance_hook_has_a_java_label_in_the_java_color(self):
        hook = {"type": "call", "kind": "java", "javaClass": "C", "method": "m", "methodType": "instance", "argsIn": []}

        top = format_hook_event(hook, width=70).split()[0]

        assert top.plain.startswith("┌─ java (instance) ─")
        assert top.cell_len == 70
        assert _style_of(top, " java (instance) ") == EVENT_JAVA_STYLE
        assert _style_of(top, "┌─") == EVENT_BORDER_STYLE

    def test_native_hook_has_a_native_label_in_the_native_color(self):
        hook = {"type": "call", "kind": "native", "module": "libfoo.so", "offset": "0x1a2b4", "argsIn": []}

        lines = format_hook_event(hook, width=70).split()

        assert _style_of(lines[0], " native ") == EVENT_NATIVE_STYLE
        assert lines[-1].plain == "└" + "─" * 68 + "┘"
        assert _style_of(lines[-1], "└") == EVENT_BORDER_STYLE

    def test_objc_hook_prints_class_and_selector_in_the_objc_color(self):
        hook = {
            "type": "call",
            "kind": "objc",
            "objcClass": "NSUserDefaults",
            "method": "-setObject:forKey:",
            "argsIn": [{"type": "id", "name": "value"}, {"type": "NSString *", "name": "key"}],
        }

        text = format_hook_event(hook, width=100)
        lines = _plain(text)

        assert lines[0].startswith("┌─ objc ─")
        assert _style_of(text.split()[0], " objc ") == EVENT_OBJC_STYLE
        assert "│ class:        NSUserDefaults" in lines
        assert "│ method:       -setObject:forKey:(id value, NSString * key)" in lines

    def test_swift_hook_prints_type_and_method_in_the_swift_color(self):
        hook = {
            "type": "call",
            "kind": "swift",
            "swiftType": "CryptoKit.AES.GCM",
            "swiftKind": "enum",
            "method": "seal(_:using:nonce:)",
            "methodType": "static",
            "symbol": "$s9CryptoKit3AESO3GCMO4seal_5using5nonceAE9SealedBoxVx_AA12SymmetricKeyVAE5NonceVSgtK10Foundation12DataProtocolRzlFZ",
            "argsIn": [
                {"type": "Foundation.Data", "value": "0x66726f6f6b79"},
                {"type": "CryptoKit.SymmetricKey", "name": "using", "value": {"sb": "0x1"}},
                {"type": "Swift.Optional<CryptoKit.AES.GCM.Nonce>", "name": "nonce", "value": None},
            ],
            "returnValue": {"type": "Swift.Optional<CryptoKit.AES.GCM.SealedBox>", "value": {"nonceByteCount": "12"}},
        }

        text = format_hook_event(hook, width=120)
        lines = _plain(text)

        assert lines[0].startswith("┌─ swift (enum, static) ─")
        assert _style_of(text.split()[0], " swift (enum, static) ") == EVENT_SWIFT_STYLE
        assert "│ type:         CryptoKit.AES.GCM" in lines
        assert "│ method:       seal(_: Foundation.Data, using: CryptoKit.SymmetricKey, nonce: CryptoKit.AES.GCM.Nonce?)" in lines
        assert "│     _: Foundation.Data" in lines
        assert "│     using: CryptoKit.SymmetricKey" in lines
        assert "│     nonce: CryptoKit.AES.GCM.Nonce?" in lines
        assert "│     CryptoKit.AES.GCM.SealedBox?" in lines

    def test_swift_zero_arg_method_keeps_empty_parentheses(self):
        hook = {
            "type": "call",
            "kind": "swift",
            "swiftType": "CryptoKit.Insecure.MD5",
            "swiftKind": "struct",
            "method": "init()",
            "methodType": "static",
        }

        assert "│ method:       init()" in _plain(format_hook_event(hook, width=100))

    def test_parameter_without_a_type_is_shown_as_a_question_mark(self):
        hook = {"type": "call", "kind": "java", "javaClass": "C", "method": "m", "argsIn": [{"name": "x"}]}

        assert "│ method:       m(? x)" in _plain(format_hook_event(hook))

    def test_exception_that_says_nothing_prints_its_type(self):
        hook = {"type": "call", "kind": "native", "module": "m", "symbol": "f", "exception": {"type": "int"}}

        assert "│ throws:       int" in _plain(format_hook_event(hook))

    def test_multiline_exception_keeps_the_gutter_and_aligns_its_lines(self):
        hook = {
            "type": "call",
            "kind": "java",
            "javaClass": "C",
            "method": "m",
            "exception": {"type": "java.lang.IllegalStateException", "value": "first\nsecond\r\n\tat C.m"},
        }

        lines = _plain(format_hook_event(hook))

        start = lines.index("│ throws:       java.lang.IllegalStateException: first")
        assert lines[start + 1 : start + 3] == ["│               second", "│                   at C.m"]

    def test_multiline_stack_frame_keeps_the_gutter(self):
        hook = {"type": "call", "kind": "native", "module": "m", "symbol": "f", "stackTrace": {"java": ["frame1\nframe1 detail", "frame2"]}}

        lines = _plain(format_hook_event(hook))

        assert lines[-4:-1] == ["│ stack trace:  frame1", "│               frame1 detail", "│               frame2"]

    def test_control_characters_are_escaped(self):
        hook = {"type": "call", "kind": "java", "javaClass": "C\x1b[2J", "method": "m", "argsIn": []}

        out = format_hook_event(hook).plain

        assert "\x1b" not in out
        assert "│ class:        C\\x1b[2J" in out.splitlines()

    def test_control_characters_in_the_label_are_escaped(self):
        hook = {"type": "call", "kind": "java", "javaClass": "C", "method": "m", "methodType": "static\x1b[2J"}

        assert _plain(format_hook_event(hook, width=70))[0].startswith("┌─ java (static\\x1b[2J) ─")

    @pytest.mark.parametrize("kind", [None, "other\x1b[2J"])
    def test_rejects_an_event_of_an_unknown_kind(self, kind):
        with pytest.raises(ValueError, match=r"^unknown kind of event: "):
            format_hook_event({"type": "call", "kind": kind, "\x1b[2J": "v"}, width=70)

    def test_wide_characters_are_wrapped_by_terminal_cells(self):
        value = "中文字符" * 40
        hook = {
            "type": "call",
            "kind": "java",
            "javaClass": "com.例え.クラス" * 10,
            "method": "m😀",
            "argsIn": [{"type": "java.lang.String", "name": "s", "value": value}],
        }

        lines = format_hook_event(hook, width=60).split()

        assert all(line.cell_len <= 60 for line in lines)
        assert lines[0].cell_len == lines[-1].cell_len == 60
        plain = [line.plain for line in lines]
        value_lines = plain[plain.index("│     java.lang.String s") + 1 : -1]
        assert "".join(line[2:].strip() for line in value_lines) == repr(value)

    def test_list_of_dicts_keeps_all_their_fields(self):
        hook = {
            "type": "call",
            "kind": "java",
            "javaClass": "C",
            "method": "m",
            "argsIn": [{"type": "java.util.List", "name": "users", "value": [{"name": "alice", "id": 1}]}],
        }

        lines = _plain(format_hook_event(hook))

        assert lines[lines.index("│     java.util.List users") + 1] == "│       [{'id': 1, 'name': 'alice'}]"


class TestParamColors:
    _HOOK = {
        "type": "call",
        "kind": "native",
        "module": "libc.so",
        "symbol": "write",
        "argsIn": [
            {"type": "int", "value": 1},
            {"type": "const void *", "name": "buf", "value": "...."},
            {"type": "size_t", "name": "count", "value": "4"},
        ],
        "argsOut": [
            {"type": "const void *", "name": "buf", "value": "done"},
            {"type": "int", "name": "extra", "value": 2},
        ],
    }

    def test_each_parameter_in_the_signature_has_its_own_color(self):
        signature = _line_with(format_hook_event(self._HOOK), "function:")

        styles = [_style_of(signature, p) for p in ("int", "const void * buf", "size_t count")]
        assert None not in styles
        assert len(set(styles)) == 3

    def test_argument_rows_use_the_color_of_their_parameter(self):
        lines = format_hook_event(self._HOOK).split()
        signature = _line_with(lines, "function:")
        rows = lines[[line.plain for line in lines].index("│ arguments in:") + 1 :]

        assert _style_of(rows[0], "int") == _style_of(signature, "int")
        assert _style_of(rows[2], "const void * buf") == _style_of(signature, "const void * buf")
        assert _style_of(rows[4], "size_t count") == _style_of(signature, "size_t count")

    def test_out_rows_match_their_in_row_by_name_and_others_get_a_new_color(self):
        lines = format_hook_event(self._HOOK).split()
        signature = _line_with(lines, "function:")
        out_rows = lines[[line.plain for line in lines].index("│ arguments out:") + 1 :]

        assert _style_of(out_rows[0], "const void * buf") == _style_of(signature, "const void * buf")
        assert _style_of(out_rows[2], "int extra") not in {_style_of(signature, p) for p in ("int", "const void * buf", "size_t count")}

    def test_wrapped_signature_keeps_parameter_colors_across_lines(self):
        hook = {"type": "call", "kind": "native", "module": "m", "symbol": "f", "argsIn": [{"type": "t" * 30, "name": f"p{i}"} for i in range(4)]}

        lines = format_hook_event(hook, width=60).split()

        start = next(i for i, line in enumerate(lines) if "function:" in line.plain)
        continuation = lines[start + 1]
        assert _style_of(continuation, "t") is not None
        assert all(line.cell_len <= 60 for line in lines)


class TestIntegerStrings:
    def _row(self, t, v):
        hook = {"type": "call", "kind": "native", "module": "m", "symbol": "f", "argsIn": [{"type": t, "name": "x", "value": v}]}
        lines = _plain(format_hook_event(hook))
        return lines[lines.index(f"│     {t} x") + 1]

    def test_64_bit_integer_types_are_printed_without_quotes(self):
        for t in ("size_t", "ssize_t", "const size_t", "unsigned long", "off_t", "uint64_t", "long", "jlong", "java.lang.Long", "NSInteger", "NSUInteger", "CFIndex", "Swift.Int", "Swift.UInt64"):
            assert self._row(t, "524288") == "│       524288", t

    def test_negative_values_are_printed_without_quotes(self):
        assert self._row("ssize_t", "-1") == "│       -1"

    def test_strings_of_other_types_keep_their_quotes(self):
        assert self._row("const char *", "524288").endswith("'524288'")

    def test_non_numeric_values_keep_their_quotes(self):
        assert self._row("size_t", "0x10").endswith("'0x10'")


def _style_of(line: Text, text: str) -> str | None:
    index = line.plain.index(text)
    styles = [str(span.style) for span in line.spans if span.start <= index < span.end]
    return styles[-1] if styles else None


def _line_with(text: Text | Iterable[Text], part: str) -> Text:
    lines = text.split() if isinstance(text, Text) else text
    return next(line for line in lines if part in line.plain)


def _plain(text: Text) -> list[str]:
    return text.plain.splitlines()


class TestLocalTime:
    def test_converts_the_utc_timestamp_to_local_time(self, monkeypatch):
        monkeypatch.setenv("TZ", "Europe/Zurich")
        time.tzset()
        try:
            assert _local_time("2026-09-27T07:49:16.405Z") == "2026-09-27 09:49:16.405"
        finally:
            monkeypatch.delenv("TZ")
            time.tzset()

    def test_keeps_anything_it_cannot_parse(self):
        assert _local_time("t") == "t"
        assert _local_time("2026-09-27T07:49:16") == "2026-09-27T07:49:16"
