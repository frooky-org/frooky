from __future__ import annotations

import json
import sys

import pytest
import record_examples
from device_lib._device import ROOT, Device
from record_examples import NOW, Recorded, Version, all_examples, check_example, compare, examine_device, plan, read_run
from release_lib import _record_device
from release_lib._event_changes import changed_names, changes, fields_of, unstable
from release_lib._example_runs import EXAMPLES, Run, plan_runs
from release_lib._expected_events import expected_comment, not_found

EMULATOR = Device(id="emulator", platform="android", kind="emulator", frida_mode="server", arch="x86_64")
PHONE = Device(id="phone", platform="android", kind="device", frida_mode="server", arch="arm64-v8a")
SIMULATOR = Device(id="simulator", platform="ios", kind="simulator", frida_mode="gadget")
IPHONE = Device(id="iphone", platform="ios", kind="device", frida_mode="gadget")

EVENT = {
    "javaClass": "org.example.MastgTest",
    "method": "receiveInt",
    "argsIn": [{"type": "int", "name": "count", "value": 42}, {"type": "java.lang.String", "name": "text", "value": "Welcome..."}, {"type": "java.lang.Object", "value": "org.example.Session@75da55a"}],
    "returnValue": {"type": "double", "value": 1e308},
    "objectId": "75da55a",
}


def missing(comment: str, *events: dict, log: str = "", name: str = "example.yaml") -> list[str]:
    return not_found(name, f" Expected events:\n   {comment}", events or (EVENT,), log)


@pytest.mark.parametrize(
    "comment",
    [
        'receiveInt: argsIn [{type: int, name: count, value: 42}, {..., name: text, value: "Welcome..."}], returnValue {type: double, value: 1e308}',
        "MastgTest.receiveInt: argsIn count 42",
        'receiveInt: argsIn [{type: java.lang.String,\n                name: text, value: "Wel..."}]',
        'receiveInt: "Welcome..." (none for "theme"), not "button_click"',
        'receiveInt: count 42 (without the decoder: "0x2a")',
        'receiveInt: objectId "8dd038b", another one in every run',
        'receiveInt: returnValue "org.example.Session@8dd038b"',
        "receiveInt: 3 events, the first 5 of 12 bytes",
        "receiveLong: none, it returns 7",
        "receiveInt: {type: int, value: <n>}, {type: the same}, {type: up to 4 frames}",
        "receiveInt: 42 (the count)",
        "receiveInt: none for the key 7",
        "Other.receiveInt: none",
    ],
)
def test_a_comment_that_fits_the_events(comment):
    assert missing(comment) == []


@pytest.mark.parametrize(
    ("comment", "expected"),
    [
        ('receiveInt: argsIn [{name: text, value: "Goodbye"}]', ['"Goodbye"']),
        ("receiveInt: argsIn [{type: long, value: 42}]", ["type: long"]),
        ("receiveInt: argsIn [{type: int, value: 43}]", ["value: 43.0"]),
        ('receiveInt: argsIn [{label: "Welcome..."}]', ["label:"]),
        ("receiveInt: count 43", ["count 43"]),
        ("receiveInt: values [42, 43]", ["43"]),
        ("receiveLong: count 42", ["receiveLong:"]),
        ("receive: count 42", ["receive:"]),
        ("receiveInt: 43", ["receiveInt 43"]),
        ("receiveInt: true (the default)", ["receiveInt true"]),
        ("receiveInt: none, it returns 7", ["receiveInt: none (1 events)"]),
        ('receiveInt: returnValue "org.example.Other@8dd038b"', ['"org.example.Other@8dd038b"']),
        ("receiveInt: no event", ["receiveInt: none (1 events)"]),
        ('receiveInt: "Wel\n        come"', ['"Wel\n        come"']),
    ],
)
def test_what_a_comment_names_and_no_event_has(comment, expected):
    assert missing(comment) == expected


@pytest.mark.parametrize(
    ("label", "event"),
    [
        ("URL init(string:)", {"swiftType": "Foundation.URL", "method": "init(string:)"}),
        ("URL init", {"swiftType": "Foundation.URL", "method": "init(string:)"}),
        ("-receiveURL", {"objcClass": "MastgObjcTest", "method": "-receiveURL:"}),
        ("-canEvaluatePolicy:error:", {"objcClass": "LAContext", "method": "-canEvaluatePolicy:error:"}),
        ("Secret.$init", {"javaClass": "org.example.Secret", "method": "$init"}),
        ("read_status", {"module": "libc.so", "symbol": "read_status"}),
        ("offset 0x1d14", {"module": "App", "offset": "0x1d14"}),
    ],
)
def test_how_a_comment_names_a_method(label, event):
    assert missing(f"{label}: 1 event", event) == []
    assert missing(f"{label}: 1 event") == [f"{label}:"]
    assert missing(f"{label}: none", event) == [f"{label}: none (1 events)"]
    assert missing(f"{label}: none") == []


def test_a_method_of_a_type_with_a_longer_name_is_another_one():
    assert missing("URL init: none", {"swiftType": "Foundation.URLQueryItem", "method": "init(name:value:)"}) == []


def test_the_name_of_a_class_or_of_a_mangled_symbol():
    assert missing("AlertDialog.Builder: 2 events", {"javaClass": "android.app.AlertDialog.Builder", "method": "setTitle"}) == []
    assert missing("writeString16: 2 events", {"module": "libbinder.so", "symbol": "_ZN7android6Parcel13writeString16EPKDsm"}) == []


def test_a_value_belongs_to_its_key():
    assert missing("receiveInt: {name: int}") == ["name: int"]


def test_a_quoted_text_can_be_in_the_log():
    assert missing('receiveInt: "Skipping ... (int)"', log="INFO Skipping receiveInt (int)") == []
    assert missing('receiveInt: "Skipping ... (int)"', log="INFO Hooked receiveInt (int)") == ['"Skipping ... (int)"']


def test_each_line_of_an_expected_log_is_in_the_log():
    assert missing("receiveInt: 1 event\n Expected log:\n   Decoder for A\n   Decoder for B", log="INFO Decoder for A") == ["Decoder for B"]


def test_the_module_of_a_release_build():
    event = {"stackTrace": {"native": ["run() (MASTestApp:0x104)"]}}
    assert missing('stackTrace: ["run() (MASTestApp.debug.dylib:0x...)"]', event) == []


def test_the_comment_ends_with_the_comment_block():
    assert expected_comment("a: 1\n# Expected events:\n#   b: 2\nc: 3\n# d\n") == " Expected events:\n   b: 2"
    assert expected_comment("a: 1\n") is None


def test_every_example_has_a_comment_and_is_recorded_or_left_out():
    examples = all_examples(ROOT, "")
    assert [name for name in examples if expected_comment((ROOT / EXAMPLES / name).read_text(encoding="utf-8")) is None] == []
    for device in (EMULATOR, PHONE, SIMULATOR, IPHONE):
        names = [name for name in examples if name.startswith(f"{device.platform}/")]
        runs, left_out = plan_runs(names, device, ROOT)
        assert {name for run in runs for name in run.examples} | set(left_out) == set(names)


def test_examples_that_need_a_run_of_their_own():
    names = [
        "android/java/03_decoders/01_java_types.yaml",
        "android/java/08_early_hooking/01_spawn_vs_attach.yaml",
        "android/java/10_set_values/01_numbers_and_booleans.yaml",
        "android/native/01_basic_hooking/01_hook_by_symbol.yaml",
        "android/native/08_early_hooking/02_calls_while_loading.yaml",
        "android/native/09_custom_scripts/01_crash.yaml",
    ]
    runs, left_out = plan_runs(names, EMULATOR, ROOT)
    assert left_out == {}
    assert {run.name: run.examples for run in runs} == {
        "value-passing-java": names[:2],
        "value-passing-java-attach": [names[1]],
        "android-java-10_set_values-01_numbers_and_booleans": [names[2]],
        "value-passing-native": [names[3]],
        "value-passing-native-early": [names[4]],
        "android-native-09_custom_scripts-01_crash": [names[5]],
    }
    assert [run.name for run in runs if not run.spawn] == ["value-passing-java-attach"]
    assert (runs[-1].crashes, runs[-1].script) == (True, "docs/examples/android/native/09_custom_scripts/01_crash.js")


def test_an_offset_fits_one_build_only():
    names = ["android/native/01_basic_hooking/02_hook_by_offset.yaml", "android/native/09_custom_scripts/01_crash.yaml"]
    assert set(plan_runs(names, PHONE, ROOT)[1]) == set(names)
    names = ["ios/swift/08_stripped_apps/04_offsets.yaml"]
    assert set(plan_runs(names, IPHONE, ROOT)[1]) == set(names)
    [run] = plan_runs(names, SIMULATOR, ROOT)[0]
    assert (run.app, run.spawn) == ("value-passing-release", False)


def fields(*calls: dict, state: str = "hooked"):
    return fields_of(calls, [{"module": "libc.so", "symbol": "open", "state": state}])


def call(**record):
    return {"id": "1", "timestamp": "now", "type": "call", "module": "libc.so", "symbol": "open", **record}


def test_what_differs_in_every_run_is_no_change():
    before = call(address="0x7dd4cff74d50", objectId="a", argsIn=[{"name": "fd", "value": 80}, {"value": "/proc/12/maps"}, {"value": "a.Session@75da55a"}], returnValue={"fd": 3, "path": "socket:[17]"}, stackTrace=["main+0x4 (app:0x5002e5ec)"])
    now = call(id="2", address="0x7dd4cff74d51", objectId="b", argsIn=[{"name": "fd", "value": 90}, {"value": "/proc/13/maps"}, {"value": "a.Session@8dd038b"}], returnValue={"fd": 4, "path": "socket:[18]"}, stackTrace=["main+0x4 (app:0x5002dc2c)"])
    assert changes(fields(before), fields(now), set()) == []


def test_changes_of_values_counts_and_states():
    before = fields(call(exception="Error: no"))
    now = fields(call(exception={"type": "Error", "value": "no"}), call(argsIn=[{"value": "0x010203"}]), state="notFound")
    assert changes(before, now, set()) == [
        *("libc.so open: argsIn[0].value", '  + "0x010203"'),
        *("libc.so open: exception", '  - "Error: no"'),
        *("libc.so open: exception.type", '  + "Error"'),
        *("libc.so open: exception.value", '  + "no"'),
        *("libc.so open: number of events", "  - 1", "  + 2"),
        *("libc.so open: state of the hook", "  - hooked", "  + notFound"),
    ]


def test_the_hooks_of_an_interface_are_told_apart_by_the_class_that_has_the_code():
    def states(**state_of: str):
        return fields_of([], [{"javaClass": "a.Store", "implementingClass": f"a.{name}", "method": "save", "state": state} for name, state in state_of.items()])

    assert changes(states(File="hooked", Cache="hooked"), states(File="hooked", Cache="skipped"), set()) == ["a.Store save: state of the hook in a.Cache", "  - hooked", "  + skipped"]


def test_the_name_of_a_field_that_differs_in_every_run_is_compared():
    before, now = fields(call(hashCode="a", argsIn=[{"address": "0x1"}])), fields(call(objectId="b", argsIn=[{"address": "0x2"}]))
    assert changed_names(before, now, set()) == {"- hashCode", "+ objectId"}
    assert changed_names(before, now, {("libc.so open", "hashCode")}) == {"+ objectId"}
    assert changes(before, now, set()) == []


def test_a_field_that_differs_between_two_recordings_of_a_version_is_ignored():
    once, again = fields(call(value="random 1", path="/a")), fields(call(value="random 2", path="/a"))
    assert unstable(once, again) == {("libc.so open", "value")}
    assert changes(once, fields(call(value="random 3", path="/b")), unstable(once, again)) == ["libc.so open: path", '  - "/a"', '  + "/b"']


def test_an_event_of_several_examples_belongs_to_each_of_them(tmp_path):
    first, second = f"{tmp_path / EXAMPLES}/a.yaml", f"{tmp_path / EXAMPLES}/b.yaml"
    records = [
        {"type": "session-start"},
        {"type": "call", "hookFiles": [first, second]},
        {"type": "call", "hookFiles": [second]},
        {"type": "session-end", "hooks": [{"hookFile": first, "state": "hooked"}]},
    ]
    (tmp_path / "output.ndjson").write_text("\n".join(map(json.dumps, records)), encoding="utf-8")
    (tmp_path / "frooky.log").write_text("log", encoding="utf-8")
    recorded = read_run(tmp_path, tmp_path, ["a.yaml", "b.yaml", "c.yaml"])
    assert {name: (len(example.calls), len(example.hooks), example.log) for name, example in recorded.items()} == {"a.yaml": (1, 1, "log"), "b.yaml": (2, 0, "log"), "c.yaml": (0, 0, "log")}


def test_an_example_without_events_does_not_fit():
    name = "android/java/08_early_hooking/01_spawn_vs_attach.yaml"
    assert check_example(name, Run("run", "app"), Recorded()) == ["no events"]
    assert check_example(name, Run("run", "app", late=True), Recorded()) == []
    assert check_example(name, Run("run", "app", late=True), Recorded(calls=[EVENT])) == ["1 events, although frooky attached after the start of the app"]


def test_a_new_example_gets_a_run_of_its_own(tmp_path):
    old, new = "android/java/03_decoders/01_java_types.yaml", "android/java/03_decoders/06_object_id.yaml"
    versions = [Version(NOW, ROOT, {old, new}), Version("feature/a", ROOT, {old})]
    recordings, _ = plan(EMULATOR, [old, new], versions, tmp_path)
    assert {str(recording.folder.relative_to(tmp_path)): recording.run.examples for recording in recordings} == {
        "emulator/now/value-passing-java": [old],
        "emulator/now-again/value-passing-java": [old],
        "emulator/feature_a/value-passing-java": [old],
        "emulator/feature_a-again/value-passing-java": [old],
        "emulator/now/value-passing-java-new": [new],
    }


def test_the_comparison_of_two_versions(tmp_path):
    names = ["same.yaml", "changed.yaml", "rejected.yaml", "new.yaml"]
    now, before = Version(NOW, tmp_path / "now", set(names)), Version("v1", tmp_path / "v1", {"same.yaml", "changed.yaml"})
    for version, has in ((now, names), (before, names[:3])):
        (version.root / EXAMPLES).mkdir(parents=True)
        for name in has:
            (version.root / EXAMPLES / name).write_text(f"{version.name if name == 'changed.yaml' else ''}", encoding="utf-8")
    recorded = {(version.name, False, "run", name): Recorded(calls=[call(value=version.name if name == "changed.yaml" else 1)]) for version in (now, before) for name in names[:2]}
    assert compare(before, now, names, recorded) == [
        "CHANGED since v1: rejected.yaml: only this version accepts the hook file",
        "NEW since v1: new.yaml",
        "CHANGED since v1: changed.yaml (its file changed too)",
        "    libc.so open: value",
        '      - "v1"',
        '      + "now"',
        "1 recordings are the same as with v1",
    ]


def test_a_renamed_field_is_listed_once(tmp_path):
    names = ["a.yaml", "b.yaml"]
    now, before = Version(NOW, tmp_path, set(names)), Version("v1", tmp_path, set(names))
    (tmp_path / EXAMPLES).mkdir(parents=True)
    for name in names:
        (tmp_path / EXAMPLES / name).touch()
    recorded = {(version.name, False, "run", name): Recorded(calls=[call(**{field: "1"})]) for version, field in ((now, "objectId"), (before, "hashCode")) for name in names}
    assert compare(before, now, names, recorded) == [
        "CHANGED since v1: fields whose value differs in every run, so only their names are compared",
        "    + objectId (2 examples, e.g. a.yaml)",
        "    - hashCode (2 examples, e.g. a.yaml)",
        "0 recordings are the same as with v1",
    ]


FITS, OTHER_VALUE = "android/java/03_decoders/01_fits.yaml", "android/java/03_decoders/02_other_value.yaml"
FAILED_RUN, INVALID = "android/java/10_set_values/03_failed_run.yaml", "android/java/03_decoders/04_invalid.yaml"
OFFSET = "android/native/01_basic_hooking/02_hook_by_offset.yaml"


def examine(tmp_path, monkeypatch, names: list[str], *earlier: str):
    """The report about examples whose recorded value is 1, and for a second recording of the current version 2."""
    versions = [Version(version, tmp_path / version, set(names) - {INVALID}) for version in (NOW, *earlier)]
    for version in versions:
        for name in names:
            path = version.root / EXAMPLES / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(f"# Expected events:\n#   open: {2 if name == OTHER_VALUE else 1}\n", encoding="utf-8")

    def record(_device, _url, _port, recordings):
        for recording in recordings:
            recording.folder.mkdir(parents=True)
            calls = [call(value=2 if recording.repeat and recording.version.name == NOW else 1, hookFiles=[str(recording.version.root / EXAMPLES / name)]) for name in recording.run.examples]
            (recording.folder / "output.ndjson").write_text("\n".join(map(json.dumps, calls)), encoding="utf-8")
            (recording.folder / "frooky.log").touch()
        return ["no app" if FAILED_RUN in recording.run.examples else None for recording in recordings]

    monkeypatch.setattr(record_examples, "ROOT", tmp_path / NOW)
    monkeypatch.setattr(record_examples, "record", record)
    monkeypatch.setattr(record_examples, "validation_error", lambda _root, names: f"{names[0]} is invalid")
    return examine_device(PHONE, "url", None, tmp_path / "out", versions, names)


def test_the_report_of_a_device_on_which_everything_fits(tmp_path, monkeypatch):
    # An example that the device can't record is no mistake of the example.
    lines, fits = examine(tmp_path, monkeypatch, [FITS, OFFSET])
    assert fits
    assert lines == [f"1 of 2 examples recorded, in {tmp_path / 'out' / 'phone'}", f"NOT CHECKED: {OFFSET}: its offsets are those of the x86_64 build"]


@pytest.mark.parametrize(
    ("name", "problem"),
    [
        (OTHER_VALUE, f"DOESN'T FIT: {OTHER_VALUE}: not in the events: open 2"),
        (FAILED_RUN, "DOESN'T FIT: now: android-java-10_set_values-03_failed_run was not recorded"),
        (INVALID, f"DOESN'T FIT: {INVALID}: frooky doesn't accept the hook file: {INVALID} is invalid"),
    ],
)
def test_the_report_of_a_device_on_which_an_example_does_not_fit(tmp_path, monkeypatch, name, problem):
    lines, fits = examine(tmp_path, monkeypatch, [FITS, name])
    assert not fits
    assert [line for line in lines if line.startswith("DOESN'T FIT")] == [lines[1]]
    assert lines[1].startswith(problem)


def test_the_report_names_what_differs_between_two_recordings_of_a_version(tmp_path, monkeypatch):
    lines, fits = examine(tmp_path, monkeypatch, [FITS], "v1")
    assert fits
    assert lines[1:] == [f"NOT COMPARED: {FITS}: libc.so open: value (it differs between two recordings of one version)", "1 recordings are the same as with v1"]


@pytest.mark.parametrize(("reports", "exit_code"), [([True, True], 0), ([True, False], 1), ([True, None], 1)])
def test_the_exit_code(monkeypatch, capsys, reports, exit_code):
    fits = dict(zip((EMULATOR.id, PHONE.id), reports, strict=True))

    def examine_device(device, *_):
        if fits[device.id] is None:
            raise RuntimeError("no app")
        return [f"report of {device.id}"], fits[device.id]

    monkeypatch.setattr(sys, "argv", ["record_examples.py", "-a"])
    monkeypatch.setattr(record_examples, "apply_adb_host", lambda _host: None)
    monkeypatch.setattr(record_examples, "select_devices", lambda *_, **__: [EMULATOR, PHONE])
    monkeypatch.setattr(record_examples, "ready_appium_urls", lambda *_: ({EMULATOR.id: "url", PHONE.id: "url"}, {}))
    monkeypatch.setattr(record_examples, "warn_about_old_agent", lambda: None)
    monkeypatch.setattr(record_examples, "accepted_examples", lambda _root, names: set(names))
    monkeypatch.setattr(record_examples, "examine_device", examine_device)
    assert record_examples.main() == exit_code
    output = capsys.readouterr().out
    assert "report of emulator" in output
    assert ("FAILED: RuntimeError: no app" in output) == (None in reports)


def test_a_run_that_fails_does_not_stop_the_others(monkeypatch):
    closed = []

    class Recorder:
        def __init__(self, _platform):
            pass

        def record(self, run, _root, _folder):
            if run.name == "first":
                pytest.fail("no app\nlog of frooky")

        def close(self):
            closed.append(True)

    monkeypatch.setattr(_record_device, "Recorder", Recorder)
    monkeypatch.setenv("PYTHONPATH", "")
    recordings = [{"title": name, "root": "root", "folder": "folder", "run": {"name": name, "app": "app"}} for name in ("first", "second")]
    assert _record_device.record_all({"platform": "android", "recordings": recordings}) == ["Failed: no app", None]
    assert closed == [True]


def test_the_examples_that_a_version_accepts(tmp_path, monkeypatch):
    (tmp_path / EXAMPLES).mkdir(parents=True)
    for name in ("valid.yaml", "invalid.yaml"):
        (tmp_path / EXAMPLES / name).touch()

    class Result:
        def __init__(self, command, **_):
            self.returncode = int(any("invalid" in argument for argument in command))
            self.stdout, self.stderr = "invalid.yaml: no hooks\n", ""

    monkeypatch.setattr(record_examples.subprocess, "run", Result)
    assert record_examples.accepted_examples(tmp_path, ["valid.yaml", "invalid.yaml", "missing.yaml"]) == {"valid.yaml"}
    assert record_examples.validation_error(tmp_path, ["invalid.yaml"]) == "invalid.yaml: no hooks"
