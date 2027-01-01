from __future__ import annotations

import re
from pathlib import Path

import pytest
import yaml

from frooky.runner.config import _hook_config_validator, load_hook_config
from frooky.runner.hook_file_checks import check_hooks


def mistake_of(collection: str, hook: str, **top_level: str) -> str:
    """What is wrong with a hook, without its place in the file, or an empty text."""
    lines = [f"{key}: {value}" for key, value in top_level.items()]
    config = yaml.safe_load("\n".join([*lines, f"hookCollections: [{{ {collection}, hooks: [{hook}] }}]"]))
    try:
        check_hooks(config)
    except ValueError as err:
        return str(err).removeprefix("hookCollections[0].hooks[0]").removeprefix(".")
    return ""


def of_param(collection: str, param: str) -> str:
    """The same for the only parameter of a hook."""
    name = "symbol: open" if "module" in collection else "method: '-open:'" if "objcClass" in collection else "method: open"
    return mistake_of(collection, f"{{ {name}, params: [{param}] }}").removeprefix("params[0]").removeprefix(": ").removeprefix(".")


JAVA, NATIVE, OBJC, SWIFT = "javaClass: a.B", "module: libc.so", "objcClass: Api", "swiftType: App.Api"


class TestFilters:
    @pytest.mark.parametrize(
        ("condition", "problem"),
        [
            ("{ min: 5, max: 1 }", ": 'min: 5' is greater than 'max: 1', so no value matches"),
            ("{ min: 1, max: 0 }", ": 'min: 1' is greater than 'max: 0', so no value matches"),
            ("{ min: 0, max: -1 }", ": 'min: 0' is greater than 'max: -1', so no value matches"),
            ("{ not: { min: 0.5, max: 0.1 } }", ".not: 'min: 0.5' is greater than 'max: 0.1', so no value matches"),
            ("{ fields: { size: { min: 5, max: 1 } } }", ".fields.size: 'min: 5' is greater than 'max: 1', so no value matches"),
            ('{ matches: "(?i)token" }', ".matches: '(?i)token' is no regular expression of JavaScript: it has no '(?i)'. To ignore the case of a letter, write both forms, e.g. '[Tt]oken'"),
            ('{ matches: "(?P<name>a)" }', ".matches: '(?P<name>a)' is no regular expression of JavaScript: it has no '(?P<'. Write '(?<' for a named group"),
            ('{ matches: "(?>a)" }', ".matches: '(?>a)' is no regular expression of JavaScript: it has no '(?>'"),
            ('{ matches: "*.db" }', ".matches: '*.db' is no regular expression of JavaScript: there is nothing that '*' can repeat. '.*' stands for any text"),
            ('{ matches: "a++" }', ".matches: 'a++' is no regular expression of JavaScript: there is nothing that '+' can repeat. '.*' stands for any text"),
            ('{ matches: "(a|b" }', ".matches: '(a|b' is no regular expression of JavaScript: a '(' isn't closed"),
            ('{ matches: "a)" }', ".matches: 'a)' is no regular expression of JavaScript: a ')' has no '('"),
            ('{ matches: "[a-z" }', ".matches: '[a-z' is no regular expression of JavaScript: a '[' isn't closed"),
            ("{ matches: 'a\\' }", ".matches: 'a\\' is no regular expression of JavaScript: nothing follows the last '\\'"),
        ],
    )
    def test_rejects_a_condition_that_no_value_can_meet(self, condition, problem):
        assert of_param(NATIVE, f"[int, x, {{ argFilter: {condition} }}]") == f"argFilter{problem}"
        assert mistake_of(NATIVE, f"{{ symbol: open, returns: [int, {{ returnFilter: {condition} }}] }}") == f"returns.returnFilter{problem}"

    @pytest.mark.parametrize(
        "condition",
        [
            "{ min: 1, max: 1 }",
            "{ min: 5 }",
            "{ equals: 5 }",
            *(f"{{ matches: '{pattern}' }}" for pattern in (r"^(3|5)$", r"\.db$", r"\(?i\)", "[(?i)]", "[*+(]", "[^]*", "[]", "a*?b", "(?:a)+", "(?=a)b", "(?<=a+)b", "(?<n>a)", "a{2}", "}{", r"\[")),
        ],
    )
    def test_accepts_every_condition_that_works(self, condition):
        assert of_param(NATIVE, f"[int, x, {{ argFilter: {condition} }}]") == ""

    def test_checks_the_caller_filter_on_every_level(self):
        wrong = '{ callerFilter: { not: { matches: "*.so" } } }'
        collection = f"{NATIVE}, settings: {wrong}"

        assert mistake_of(NATIVE, "open", settings=wrong).startswith("settings.callerFilter.not.matches: '*.so' is no regular expression")
        assert mistake_of(collection, "open").startswith("hookCollections[0].settings.callerFilter.not.matches: '*.so'")
        assert mistake_of(NATIVE, f"[open, {wrong}]").startswith("callerFilter.not.matches: '*.so'")
        assert mistake_of(NATIVE, f"{{ symbol: open, settings: {wrong} }}").startswith("settings.callerFilter.not.matches: '*.so'")
        assert mistake_of(NATIVE, "[open, { callerFilter: ~ }]", settings="{ callerFilter: ~ }") == ""


class TestReturns:
    @pytest.mark.parametrize("setting", ["returnFilter: { equals: 1 }", "set: 1", "decoder: hex"])
    def test_rejects_what_needs_a_value_if_nothing_is_returned(self, setting):
        name = setting.partition(":")[0]

        assert mistake_of(NATIVE, f"{{ symbol: free, returns: [void, {{ {setting} }}] }}") == f"returns: a 'void' function returns no value, so it can't have '{name}'"
        assert mistake_of(JAVA, f"{{ method: $init, returns: {{ {setting} }} }}") == f"returns: a constructor returns no value, so it can't have '{name}'"

    @pytest.mark.parametrize("declared", ["void", "float", "double"])
    def test_rejects_errno_if_the_type_has_no_value_for_a_failure(self, declared):
        assert mistake_of(NATIVE, f"{{ symbol: f, returns: [{declared}, {{ errno: true }}] }}") == f"returns: 'errno' has no effect with '{declared}', as only a returned -1 or NULL says that a call failed"

    @pytest.mark.parametrize(
        ("collection", "hook"),
        [
            (NATIVE, "{ symbol: free, returns: void }"),
            (NATIVE, "{ symbol: free, returns: [void, { maxLength: 5, errno: false }] }"),
            (NATIVE, "{ symbol: open, returns: [int, { errno: true, returnFilter: { min: 0 }, set: 1 }] }"),
            (NATIVE, "{ symbol: f, returns: [void *, { errno: true, returnFilter: { equals: 1 } }] }"),
            (JAVA, "{ method: $init, returns: { maxLength: 5 } }"),
            (JAVA, "{ method: clear, returns: { returnFilter: { equals: 1 } } }"),
        ],
    )
    def test_accepts_every_setting_that_can_have_an_effect(self, collection, hook):
        assert mistake_of(collection, hook) == ""


class TestSet:
    @pytest.mark.parametrize(
        ("collection", "declared", "value", "needed"),
        [
            (JAVA, "boolean", '"true"', 'true or false, not "true"'),
            (JAVA, "boolean", "~", "true or false, not null"),
            (NATIVE, "bool", "1", "true or false, not 1"),
            (OBJC, "BOOL", "1", "true or false, not 1"),
            (SWIFT, "Bool", '"yes"', 'true or false, not "yes"'),
            (JAVA, "byte", "4000", "a whole number from -128 to 127, not 4000"),
            (JAVA, "int", "1.5", "a whole number from -2147483648 to 2147483647, not 1.5"),
            (JAVA, "int", "true", "a whole number from -2147483648 to 2147483647, not true"),
            (JAVA, "long", '"5"', 'a whole number from -9223372036854775808 to 9223372036854775807, not "5"'),
            (JAVA, "char", '"ab"', 'a text of one character, not "ab"'),
            (JAVA, "double", '"1.5"', 'a number, not "1.5"'),
            (JAVA, "java.lang.String", "5", "a text or null, not 5"),
            (JAVA, "String", "[a]", 'a text or null, not ["a"]'),
            (JAVA, '"byte[]"', '"abc"', 'a list of numbers, { hex: ... }, { base64: ... } or null, not "abc"'),
            (NATIVE, "int", "4294967295", "a whole number from -2147483648 to 2147483647, not 4294967295"),
            (NATIVE, "uint8_t", "-1", "a whole number from 0 to 255, not -1"),
            (NATIVE, "int", "~", "a whole number from -2147483648 to 2147483647, not null"),
            (SWIFT, "UInt16", "70000", "a whole number from 0 to 65535, not 70000"),
        ],
    )
    def test_rejects_a_value_that_does_not_fit_the_type(self, collection, declared, value, needed):
        assert of_param(collection, f"[{declared}, x, {{ set: {value} }}]") == f"set: a '{declared.strip(chr(34))}' needs {needed}"

    @pytest.mark.parametrize(
        ("collection", "declared", "value"),
        [
            (JAVA, "boolean", "false"),
            (JAVA, "byte", "-128"),
            (JAVA, "int", "5.0"),
            (JAVA, "long", "9223372036854775807"),
            (JAVA, "char", '"é"'),
            (JAVA, "float", "1"),
            (JAVA, "java.lang.String", "~"),
            (JAVA, '"byte[]"', "[1, 2]"),
            (JAVA, '"byte[]"', "{ hex: 00ff }"),
            (JAVA, '"byte[]"', "~"),
            (JAVA, "java.lang.Object", "5"),
            (JAVA, "java.util.Map", "{ color: hex, hex: 5 }"),
            (NATIVE, "int", "true"),
            (NATIVE, "unsigned int", "4294967295"),
            (NATIVE, "uint32_t", "4294967295"),
            (NATIVE, "uint64_t", "-1"),
            (NATIVE, "uint64_t", "18446744073709551615"),
            (NATIVE, "jstring", "~"),
            (NATIVE, "const char *", '"text"'),
            (NATIVE, "myflags_t", '"text"'),
            # The agent takes the type of the method itself.
            (OBJC, "int", "5000000000"),
            (SWIFT, "Int", "5000000000"),
            (SWIFT, '"Bool?"', "~"),
        ],
    )
    def test_accepts_every_value_that_fits_or_whose_type_only_the_agent_knows(self, collection, declared, value):
        assert of_param(collection, f"[{declared}, x, {{ set: {value} }}]") == ""

    @pytest.mark.parametrize(
        ("value", "problem"),
        [
            ('{ hex: "abc" }', ".hex: 'abc' has an odd number of digits"),
            ('{ hex: "zz" }', ".hex: 'zz' has a character that isn't a hex digit"),
            ('{ base64: "a" }', ".base64: 'a' isn't valid Base64"),
            ('{ base64: "ab+_" }', ".base64: 'ab+_' isn't valid Base64"),
            ('{ base64: "YQ===" }', ".base64: 'YQ===' isn't valid Base64"),
            ('[{ hex: "00" }, { hex: "0" }]', "[1].hex: '0' has an odd number of digits"),
            ('{ key: { hex: "0" }, other: 1 }', ".key.hex: '0' has an odd number of digits"),
        ],
    )
    def test_rejects_bytes_that_cannot_be_read(self, value, problem):
        assert of_param(OBJC, f"[id, x, {{ set: {value} }}]") == f"set{problem}"
        assert mistake_of(OBJC, f"{{ method: -key, returns: {{ set: {value} }} }}") == f"returns.set{problem}"

    @pytest.mark.parametrize("value", ['{ hex: "" }', '{ hex: "0x00 FF" }', '{ hex: "x0f" }', '{ base64: "YQ==" }', '{ base64: "YQ" }', '{ base64: "a-_b" }', '{ base64: "a+/b" }', "{ base64: ~ }"])
    def test_accepts_every_form_of_bytes(self, value):
        assert mistake_of(OBJC, f"{{ method: -key, returns: {{ set: {value} }} }}") == ""

    def test_rejects_digits_without_quotes_which_yaml_reads_as_a_number(self):
        assert of_param(JAVA, '["byte[]", x, { set: { hex: 1234 } }]') == "set.hex: write the digits in quotes, as 1234 is a number in YAML"
        assert of_param(NATIVE, "[void *, x, { set: { base64: 1234 } }]") == "set.base64: write the digits in quotes, as 1234 is a number in YAML"
        assert of_param(JAVA, '["byte[]", x, { set: { hex: "1234" } }]') == ""
        # The field of a map.
        assert of_param(JAVA, "[android.os.Bundle, x, { set: { hex: 1234 } }]") == ""

    def test_rejects_a_value_for_a_parameter_that_is_only_read_after_the_call(self):
        problem = "'set' has no effect with 'direction: out'. Leave out the direction, so that the method gets the value"

        assert of_param(JAVA, '["byte[]", x, { direction: out, set: [1] }]') == problem
        assert of_param(OBJC, "[id, x, { direction: out, set: a }]") == problem
        assert of_param(NATIVE, "[int *, x, { direction: out, set: [1] }]") == ""
        assert of_param(SWIFT, "[inout Int, x, { direction: out, set: 5 }]") == ""
        assert of_param(JAVA, '["byte[]", x, { direction: inout, set: [1] }]') == ""


class TestObjcArguments:
    @pytest.mark.parametrize(
        ("method", "params", "problem"),
        [
            ("-setObject:forKey:", "[id]", "'-setObject:forKey:' takes 2 arguments, one for each colon, but 'params' has 1"),
            ("+URLWithString:", "[id, id]", "'+URLWithString:' takes 1 argument, one for each colon, but 'params' has 2"),
            ("-length", "[int]", "'-length' takes no arguments, but 'params' has 1"),
            ("-setObject:forKey:", "[]", "'-setObject:forKey:' takes 2 arguments, one for each colon, but 'params' has 0"),
        ],
    )
    def test_rejects_another_number_of_parameters_than_the_selector_has(self, method, params, problem):
        assert mistake_of(OBJC, f"{{ method: '{method}', params: {params} }}") == f": {problem}"

    @pytest.mark.parametrize("hook", ["'-setObject:forKey:'", "{ method: '-setObject:forKey:', params: [id, id] }", "{ method: '-length', params: [] }", "{ method: '-set*', params: [id, id] }"])
    def test_accepts_one_per_colon_and_every_number_for_a_pattern(self, hook):
        assert mistake_of(OBJC, hook) == ""


class TestSliceLength:
    @pytest.mark.parametrize(
        ("collection", "declared"),
        [(NATIVE, "void *"), (NATIVE, "const void *"), (OBJC, "void const * _Nonnull"), (SWIFT, "UnsafeRawPointer"), (SWIFT, "Swift.UnsafeMutablePointer<UInt8>"), (SWIFT, '"UnsafePointer<Int>?"')],
    )
    def test_is_needed_for_a_pointer_that_does_not_say_how_much_it_points_to(self, collection, declared):
        hook = f"{{ method: '-read:', params: [[{declared}, x, {{ slice: {{ offset: 4 }} }}]] }}"

        assert mistake_of(collection, hook) == f"params[0]: the 'slice' of a '{declared.strip(chr(34))}' needs a 'length', as this pointer doesn't say how much it points to"

    @pytest.mark.parametrize(
        ("collection", "param"),
        [
            (NATIVE, "[void *, x, { slice: { length: 4 } }]"),
            (NATIVE, "[void *, x, { slice: { offset: 4 }, decoder: utf16 }]"),
            (NATIVE, "[const char *, x, { slice: { offset: 4 } }]"),
            (NATIVE, "[void **, x, { slice: { offset: 4 } }]"),
            (JAVA, '["byte[]", x, { slice: { offset: 4 } }]'),
            (SWIFT, "[UnsafeRawBufferPointer, x, { slice: { offset: 4 } }]"),
        ],
    )
    def test_is_optional_for_everything_else(self, collection, param):
        assert of_param(collection, param) == ""

    def test_is_not_possible_for_an_array_that_ends_at_null(self):
        settings = "{ decoder: nullTerminatedArray, slice: { length: 4 } }"

        assert of_param(NATIVE, f'["char *const []", argv, {settings}]') == "the 'nullTerminatedArray' ends at NULL, so its 'slice' can't have a 'length'"
        assert of_param(NATIVE, '["char *const []", argv, { decoder: nullTerminatedArray, slice: { offset: 1 } }]') == ""


class TestSubclassesOfTheRootClass:
    @pytest.mark.parametrize(("key", "root", "other"), [("javaClass", "java.lang.Object", "java.lang.Thread"), ("objcClass", "NSObject", "NSOperation")])
    def test_are_not_hooked(self, key, root, other):
        problem = f"hookCollections[0]: every class extends '{root}', so 'includeSubclasses: true' would hook the whole app. Name a class below it"

        assert mistake_of(f"{key}: {root}, includeSubclasses: true", "init") == problem
        assert mistake_of(f"{key}: {root}, includeSubclasses: false", "init") == ""
        assert mistake_of(f"{key}: {other}, includeSubclasses: true", "init") == ""


def test_names_every_mistake_once_and_at_most_five():
    hook = "{ symbol: f, params: [[int, a, { argFilter: { min: 5, max: 1 } }], [bool, b, { set: 1 }]] }"
    config = yaml.safe_load(f"hookCollections: [{{ module: libc.so, hooks: [{hook}, {hook}, {hook}] }}]")

    with pytest.raises(ValueError) as error:
        check_hooks(config)

    assert [problem.partition(":")[0] for problem in str(error.value).split("; ")] == [
        "hookCollections[0].hooks[0].params[0].argFilter",
        "hookCollections[0].hooks[0].params[1].set",
        "hookCollections[0].hooks[1].params[0].argFilter",
        "hookCollections[0].hooks[1].params[1].set",
        "hookCollections[0].hooks[2].params[0].argFilter",
    ]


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


def test_a_list_has_a_limited_number_of_errors() -> None:
    config = {"hookCollections": [{"javaClass": "a.B", "hooks": list(range(1000))}]}

    assert len(list(_hook_config_validator().iter_errors(config))) == 1
    assert sum(len(error.context) for error in _hook_config_validator().iter_errors(config)) < 100


@pytest.mark.parametrize(
    "param",
    [
        pytest.param(["String", "s", {"argFilter": {"matches": "[" * 1_000_000}}], id="an open class"),
        pytest.param(["void *" + " " * 1_000_000 + "x", "p", {"slice": {"offset": 1}}], id="spaces in a type"),
    ],
)
def test_checks_of_long_texts_end(param: list) -> None:
    check_hooks({"hookCollections": [{"module": "libc.so", "hooks": [{"symbol": "f", "params": [param]}]}]})


def test_a_long_list_of_parameters_with_a_mistake_is_rejected_at_once(tmp_path: Path) -> None:
    hook_file = tmp_path / "hooks.yaml"
    hook_file.write_text(f"hookCollections:\n  - javaClass: a.B\n    hooks: [{{ method: m, params: [[{'f(a, ' * 1500}b]] }}]\n")

    with pytest.raises(ValueError, match=r"hooks\.yaml: "):
        load_hook_config(hook_file)


@pytest.mark.parametrize(("declared", "value", "message"), [("Double", None, None), ("Float", 1.5, None), ("Double", "1", "a number or null"), ("double", None, "a number")])
def test_set_takes_null_for_a_number_that_is_an_object_in_java(declared: str, value: object, message: str | None) -> None:
    config = {"hookCollections": [{"javaClass": "a.B", "hooks": [{"method": "m", "params": [[declared, "x", {"set": value}]]}]}]}
    if message is None:
        check_hooks(config)
    else:
        with pytest.raises(ValueError, match=rf"a '{declared}' needs {message}, not"):
            check_hooks(config)
