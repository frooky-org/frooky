from __future__ import annotations

import json
import re
from itertools import accumulate
from pathlib import Path
from typing import Any

import pytest
from benchmark_lib import hooks as benchmark_hooks
from benchmark_lib import install as benchmark_install
from benchmark_lib import load as benchmark_load
from benchmark_lib import tables as generate_benchmark_tables
from benchmark_lib._performance_charts import CHARTS, IOS, WIDTH, Chart, bars, draw_chart, read_totals
from benchmark_lib._performance_rows import END_TO_END, EXAMPLES
from benchmark_lib._performance_sentences import Sentence, rounded, sentences
from benchmark_lib.tables import (
    BENCHMARKS,
    MULTIPLICATION_SIGN,
    Device,
    PageError,
    Table,
    fill_chart,
    fill_examples,
    fill_page,
    fill_table,
    installation_rows,
    measure,
    number,
    page_columns,
    page_sentences,
    page_tables,
    read_pages,
    read_results,
    replace_numbers,
    stack_rows,
)

DEVICES = {"a": Device("API 35 x86_64", {}), "i": Device("iPhone", {})}
PAGE_TABLE = """\
| Hook | API 35 x86_64 (µs) | iPhone (µs) |
| --- | ---: | ---: |
| Native | 1 | 2 |
| Java, 1 / 10 calls | … | - |

<sub>The values are medians of … runs. `-` means that the case doesn't exist on this platform.</sub>

| Other | API 35 x86_64 (µs) |
| --- | ---: |
| Native | 1 |

End"""


def hooks_table(data: dict) -> Table:
    return Table("Hook", {"Native": "native", "Java, 1 / 10 calls": "java"}, data, lambda result: result["ns"], 2, lambda result: result["runs"])


def read(tmp_path, *reports):
    file = tmp_path / "results.json"
    file.write_text(json.dumps(reports))
    return read_results([file])


def test_a_later_result_replaces_a_failed_one(tmp_path):
    report = {"device": "iphone (iOS 27.3)", "environment": {"arch": "arm64"}}
    failed, measured = ({**report, "results": [{"name": "native", **result}]} for result in ({"error": "the app ended"}, {"wallNs": [1000]}))
    data, _ = read(tmp_path, failed, measured)
    assert data["hooks"]["iphone"]["native"] == {"name": "native", "wallNs": [1000]}


def test_only_the_cells_of_measured_devices_change():
    filled = fill_table(PAGE_TABLE, hooks_table({"a": {"native": {"ns": [5.49], "runs": 3}, "java": {"ns": [1, 9.5], "runs": 3}}}), DEVICES)
    assert filled == PAGE_TABLE.replace("| Native | 1 | 2 |", "| Native | 5.49 | 2 |").replace("calls | … | - |", "calls | 1.00 / 9.50 | - |").replace("of … runs", "of 3 runs")


def test_a_failed_case_has_no_number(capsys):
    filled = fill_table(PAGE_TABLE, hooks_table({"a": {"native": {"error": "the app ended"}}}), DEVICES)
    assert "| Native | … | 2 |\n| Java, 1 / 10 calls | … | - |" in filled
    assert "'native' on a: the app ended" in (errors := capsys.readouterr().err) and "'java' on a: not measured" in errors


@pytest.mark.parametrize(("rows", "error"), [({"Native": "x"}, "no benchmark for the row 'Java, 1 / 10 calls'"), ({"Native": "x", "Java, 1 / 10 calls": "y", "Swift": "z"}, "has no row 'Swift'")])
def test_the_rows_of_the_page_and_the_scripts_have_to_match(rows, error):
    with pytest.raises(PageError, match=error):
        fill_table(PAGE_TABLE, Table("Hook", rows, {}, lambda _: [], 0), DEVICES)


@pytest.mark.parametrize(("value", "decimals", "text"), [(107.2, 2, "107.20"), (0.0065, 2, "<0.01"), (0.01, 2, "0.01"), (0.04, 1, "<0.1"), (0.4, 0, "0")])
def test_the_numbers_of_a_table_have_the_same_decimals(value, decimals, text):
    assert number(value, decimals) == text


def test_the_decimal_points_of_each_part_are_below_each_other():
    page = "| Hook | iPhone (µs) |\n| --- | --- |\n| a, 1 / 10 calls | … |\n| b | … |\n\nEnd"
    data = {"i": {"a": {"ns": [9.5, 85]}, "b": {"ns": [10, 1200]}}}
    table = Table("Hook", {"a, 1 / 10 calls": "a", "b": "b"}, data, lambda result: result["ns"], 1)
    assert fill_table(page, table, DEVICES).split("\n")[2:4] == ["| a, 1 / 10 calls | 9.5 / \u2007\u200785.0 |", "| b | 10.0 / 1200.0 |"]
    assert fill_table(fill_table(page, table, DEVICES), table, DEVICES) == fill_table(page, table, DEVICES)


def test_devices_are_named_like_the_columns(tmp_path):
    reports = [{"device": title, "environment": {"arch": arch}, "results": []} for title, arch in (("b (Android 16, API 36)", "arm64"), ("c (Android 15, API 35)", "x64"), ("s (iOS 27.2, simulator/gadget)", "arm64"), ("p (iOS 27.3, device/gadget)", "arm64"))]
    assert [device.column for device in read(tmp_path, *reports)[1].values()] == ["API 36 ARM64", "API 35 x86_64", "iOS Simulator", "iPhone"]


def test_an_android_device_needs_its_architecture(tmp_path):
    with pytest.raises(PageError, match="architecture"):
        read(tmp_path, {"device": "a (Android 15, API 35)", "results": [{"name": "x", "installNs": [1]}]})


def test_the_page_has_every_table_and_row():
    text = read_pages()
    data, devices = read_results([])
    for table in page_tables(data):
        assert fill_table(text, table, devices).count("\n") == text.count("\n")


@pytest.mark.parametrize("chart", CHARTS, ids=lambda chart: chart.title)
def test_a_chart_keeps_the_times_of_devices_without_results(chart):
    text = read_pages()
    assert fill_chart(text, chart, {}, {}) == text


def chart_of(title: str) -> Chart:
    return next(chart for chart in CHARTS if chart.title == title)


def page_with(chart: Chart, totals: dict) -> str:
    return "The added times are medians of 3 runs.\n\n```text\n" + "\n".join(draw_chart(chart, totals)) + "\n```\n\nEnd"


def test_a_measured_device_replaces_its_times_in_a_chart():
    chart = chart_of("Objective-C hook")
    page = page_with(chart, {"iOS Simulator": {"original function": 9, "+ record the call (frooky)": 10}})
    results = {"i": {"objc end to end: not hooked": {"wallNs": [1040, 1040]}, "objc end to end: simple hook": {"wallNs": [2100, 2100]}}}
    stack_rows(results["i"])
    filled = fill_chart(page, chart, results, DEVICES)
    totals = read_totals(filled.split("```")[1].splitlines()[1:])
    assert totals["iPhone"] == dict.fromkeys(END_TO_END["Objective-C hook"]) | {"original function": 1.0, "+ record the call (frooky)": 2.1}
    assert totals["iOS Simulator"]["original function"] == 9 and "medians of 2 runs" in filled


@pytest.mark.parametrize(("title", "way"), [("Native hooks", "gum-graft"), ("Objective-C hooks", "swizzle"), ("Swift hook (preview)", "gum-graft")])
def test_a_chart_says_how_the_hooks_get_into_an_app_on_a_jailed_iphone(title, way):
    chart = chart_of(title)
    lines = draw_chart(chart, {"iPhone": dict.fromkeys(chart.rows, 1.0)})
    assert f"jailed iPhone ({way})  " in "\n".join(lines)
    assert read_totals(lines)["iPhone"] == dict.fromkeys(chart.labels_of(IOS), 1.0)


@pytest.mark.parametrize("chart", CHARTS, ids=lambda chart: chart.title)
def test_each_number_in_a_chart_has_a_note_below_it(chart):
    text = read_pages()
    below = text[text.index(f"```text\n{chart.title}, ") :].split("```", 3)[2].split("\n#")[0]
    assert re.findall(r"<sub>([¹²³⁴⁵⁶])", below) == [label[-1] for label in chart.rows if label[-1] in "¹²³⁴⁵⁶"]


def test_a_row_is_compared_with_the_one_above_it_in_the_same_round():
    cases = {
        "java end to end: not hooked": {"wallNs": [1, 1, 1]},
        "java end to end: simple hook": {"wallNs": [10, 90, 11]},
        "java end to end: simple decoder": {"wallNs": [12, 92, 14]},
        "java end to end: complex decoder": {"error": "the app ended"},
        "java end to end: return value": {"wallNs": [11, 91, 13]},
    }
    stack_rows(cases)
    assert [result.get("stackedNs") for result in cases.values()] == [[1], [11], [13], None, [13]]


def test_the_page_needs_every_chart():
    with pytest.raises(PageError, match="no chart 'Java hook'"):
        fill_chart(PAGE_TABLE, chart_of("Java hook"), {}, {})


def test_a_bar_starts_where_the_one_above_ends():
    assert bars([1, 5, 0, None, 2.5, 13], 4) == ["▏", "█", "░", "", "░█", "░░███"]


def test_a_chart_shows_what_each_row_adds_and_the_sum():
    times: list[float | None] = [10.04, 40.0, 39.96]
    rows = ["original function", "+ javaStackTrace", "+ argFilter"]
    lines = draw_chart(Chart("Native hook", dict.fromkeys(rows, "case"), "µs"), {"API 35 x86_64": dict(zip(rows, times, strict=True))})
    assert [line.split("…")[0].split()[-4:] for line in lines[4:7]] == [["function", "██████", "10.0", "µs"], ["+30.0", "µs", "40.0", "µs"], ["~0", "µs", "40.0", "µs"]]
    assert [line.split("  ")[0] for line in lines[10:]] == ["original function", "+ argFilter"]
    assert max(map(len, lines)) <= WIDTH


@pytest.mark.parametrize("before", range(990, 1000))
def test_a_long_bar_leaves_the_numbers_in_their_columns(before):
    rows = ["original function", "+ record the call (frooky)"]
    totals = {device: dict(zip(rows, [before / 10, 100.0], strict=True)) for device in ("API 35 x86_64", "API 36 ARM64")}
    lines = draw_chart(Chart("Java hook", dict.fromkeys(rows, "case"), "µs"), totals)
    assert {len(line) for line in lines[3:]} == {len(lines[3])}


def test_the_page_has_every_sentence_with_numbers():
    text = read_pages()
    data, _ = read_results([])
    versions = page_sentences({"hooks": {"x": {}}} | {kind: {} for kind in ("host", "load", "install")}, {"x": Device("x", {})}, {"x"})
    assert versions[:2] and "frooky at commit" in versions[1].text
    for sentence in versions[:2] + sentences(data):
        sentence.numbers = lambda text=sentence.text: ["1"] * text.count("{}")
        assert replace_numbers(text, sentence)


def test_the_page_without_results_stays_the_same():
    text = "|  | API 35 x86_64 |\n| --- | --- |\n| **System** | Android 15 |\n\nText"
    assert fill_page(text, *read_results([])) == text


def test_a_sentence_needs_all_devices():
    data, _ = read_results([])
    data["hooks"]["a"] = {}
    assert page_sentences(data, DEVICES, {"API 35 x86_64", "iPhone"}) == []

    data["hooks"]["i"] = {}
    texts = [sentence.text for sentence in page_sentences(data, DEVICES, {"API 35 x86_64", "iPhone"})]
    assert any("frooky at commit" in text for text in texts)


def test_replace_numbers_changes_only_the_numbers():
    sentence = Sentence("adds {} µs to a call, and {} ms", ("hooks",), lambda: ["1-2", "3"])
    assert replace_numbers("It adds 5.5 µs to a call, and 1,000 ms at most.", sentence) == "It adds 1-2 µs to a call, and 3 ms at most."


def test_replace_numbers_refuses_a_reworded_sentence():
    with pytest.raises(PageError, match="0 sentences like"):
        replace_numbers("It needs 5 µs.", Sentence("adds {} µs", ("hooks",), lambda: ["1"]))


@pytest.mark.parametrize(("value", "expected"), [(0.0456, "0.046"), (7.0, "7"), (55.8, "56"), (6493, "6,500"), (94900, "95,000")])
def test_rounded(value, expected):
    assert rounded(value) == expected


def example_rows(text: str) -> list[list[str]]:
    lines = text.split("\n")
    start = next(index for index, line in enumerate(lines) if line.startswith("| Rule"))
    return [[cell.strip() for cell in line.strip("|").split("|")] for line in lines[start + 2 : lines.index("", start)]]


def test_an_example_shows_the_times_of_one_device_and_the_gain():
    devices = {"x": Device("API 36 ARM64", {}), "i": Device("iPhone", {})}
    data = {device: {case: {"wallNs": [time, time]} for cases in EXAMPLES.values() for case in cases} for device, time in (("x", 2000), ("i", 9000))}
    data["x"]["java: callerFilter drops"] = {"wallNs": [100, 100]}
    filled = fill_examples(read_pages(), data, devices)
    rows = {row[1]: row[2:] for row in example_rows(filled)}
    assert rows["Java hook, a short text: recorded, or dropped by a `callerFilter`"] == ["2.0", "0.1", f"**20{MULTIPLICATION_SIGN}**"]
    assert rows["Native hook: with `nativeStackTrace`, or without"] == ["2.0", "2.0", f"1.0{MULTIPLICATION_SIGN}"]
    assert "Time per call, medians of 2 runs" in filled


def test_a_failed_case_of_an_example_has_no_gain():
    data = {"x": {case: {"error": "the app ended"} for cases in EXAMPLES.values() for case in cases}}
    assert all(row[2:] == ["…", "…", "…"] for row in example_rows(fill_examples(read_pages(), data, {"x": Device("API 36 ARM64", {})})))


def test_examples_stay_without_results_of_their_device():
    assert fill_examples(read_pages(), {"i": {}}, DEVICES) == read_pages()


def test_the_devices_of_the_page_are_the_columns_of_its_tables():
    assert page_columns(read_pages()) == {"API 35 x86_64", "API 36 x86_64", "API 35 ARM64", "API 36 ARM64", "iPhone", "iOS Simulator"}


def test_the_benchmarks_accept_the_options_of_measure():
    parsers = {
        "hooks": benchmark_hooks,
        "install": benchmark_install,
        "load": benchmark_load,
    }
    for command, *options in BENCHMARKS.values():
        assert parsers[command].build_parser().parse_args(["-d", "a", "-d", "b", *options, "-o", "x.json"]).output == Path("x.json")


def test_measure_updates_the_page_after_each_device_and_goes_on_after_an_interruption(tmp_path, monkeypatch):
    (tmp_path / "hooks.json").write_text("[]")
    started = []

    class Benchmark:
        """Finishes one device per look at it."""

        def __init__(self, command, **_):
            self.output = Path(command[-1])
            self.devices = 0
            assert command[3:7] == ["-d", "a", "-d", "b"]
            started.append(command[2])

        def poll(self):
            self.devices += 1
            self.output.write_text(json.dumps([self.devices]))
            return 0 if self.devices == 2 else None

    times = iter(range(1, 1000))
    monkeypatch.setattr(generate_benchmark_tables, "FILE_CHECK_SECONDS", 0.01)
    monkeypatch.setattr(generate_benchmark_tables.subprocess, "Popen", Benchmark)
    monkeypatch.setattr(generate_benchmark_tables, "change_of", lambda file: next(times) if file.exists() else None)
    updates = []

    measure(tmp_path, None, ["a", "b"], lambda files: updates.append([file.name for file in files]))
    assert started == ["install", "load"]
    # Both at the same time, after each device of each of them.
    unfinished = ["hooks.json", "install.unfinished.json", "load.unfinished.json"]
    assert updates == [unfinished[:2], unfinished, unfinished, ["hooks.json", "install.json", "load.unfinished.json"]]
    assert sorted(file.stem for file in tmp_path.iterdir()) == sorted(BENCHMARKS)

    started.clear()
    measure(tmp_path, ["install"], ["a", "b"], lambda _: None)
    assert started == ["install"]


def installation_result(places: int, hooks: int, values: int = 189, exceptions: float = 0) -> dict[str, Any]:
    """Of a run in which finding takes 2 ms, 0.5 ms for each class and 0.1 ms for each method, preparing 0.05 ms per hook, and attaching 50 ms plus 0.15 ms per hook."""
    find, decoders, prepare, attach = 2 + 0.5 * places + 0.1 * hooks, 1.5, 0.05 * hooks, 50 + 0.15 * hooks
    install = decoders + prepare + attach
    times = {
        "totalNs": exceptions + find + install,
        "exceptionsNs": exceptions,
        "installNs": install,
        "attachNs": attach,
        "firstPrepareNs": 0.05,
        "firstAttachNs": 50.15,
        "decodersNs": decoders,
        "newDecodersNs": 1,
    }
    return {"name": "java", "hooks": hooks, "values": values, **{key: [time * 1e6] * 2 for key, time in times.items()}}


def java_cases(**counts: int) -> dict[str, dict[str, Any]]:
    return {
        "java: 1 method": installation_result(1, 1),
        "java: 10 methods of 10 classes": installation_result(10, 10),
        "java: 100 methods of 10 classes": installation_result(10, 100, **counts) | {"hooks": 102},
    }


def test_an_installation_chart_shows_what_each_step_of_100_hooks_takes():
    rows = installation_rows({"a": java_cases()})["a"]
    # 10 classes, 100 methods, their types, preparing and installing the first hook, and preparing and installing the 99 others.
    expected = [round(time, 3) for time in accumulate([2 + 5, 10, 1.5, 0.05, 50.15, 99 * 0.05, 99 * 0.15])]
    assert [round(result["stackedNs"][0] / 1e6, 3) for result in rows.values()] == expected
    chart = chart_of("Java hooks")
    totals = read_totals(fill_chart(page_with(chart, {}), chart, {"a": rows}, DEVICES).split("```")[1].splitlines()[1:])
    assert list(totals["API 35 x86_64"].values()) == [round(value, 1) for value in expected]
    assert installation_rows({"a": {"java: 1 method": installation_result(1, 1)}}) == {}


def test_an_installation_chart_names_the_measured_number_of_values():
    with pytest.raises(PageError, match=r"no row 'types of 190 values' for the case 'java'"):
        installation_rows({"a": java_cases(values=190)})


def test_an_installation_chart_names_the_measured_number_of_hooks():
    names = ("objc: 1 method", "objc: 10 methods of 10 classes", "objc: 100 methods of 10 classes")
    results = [installation_result(1, 1), installation_result(10, 10), installation_result(10, 100, values=261) | {"hooks": 157}]
    with pytest.raises(PageError, match="no row 'install 157 hooks'"):
        installation_rows({"i": dict(zip(names, results, strict=True))})


def test_the_native_chart_starts_with_the_preparation_for_exceptions():
    names = ("native: 1 function", "native: 10 functions of 10 libraries", "native: 100 functions of 10 libraries")
    results = [installation_result(*counts, exceptions=9) for counts in ((1, 1), (10, 10), (10, 100, 300))]
    rows = installation_rows({"i": dict(zip(names, results, strict=True))})["i"]
    # The exceptions, 10 libraries, 100 functions, their types, preparing 100 hooks, and installing 100 hooks.
    assert [round(result["stackedNs"][0] / 1e6, 3) for result in rows.values()] == list(accumulate([9, 2 + 5, 10, 1.5, 5, 50 + 15]))


def test_a_chart_needs_the_number_of_runs_above_it():
    chart = chart_of("Java hooks")
    with pytest.raises(PageError, match="above the chart 'Java hooks'"):
        fill_chart(page_with(chart, {}).split("\n\n", 1)[1], chart, installation_rows({"a": java_cases()}), DEVICES)


def test_other_charts_of_an_iphone_split_preparing_and_installing_the_hooks():
    names = ("objc: 1 method", "objc: 10 methods of 10 classes", "objc: 100 methods of 10 classes")
    results = (installation_result(1, 1), installation_result(10, 10), installation_result(10, 100, values=261) | {"hooks": 156})
    rows = installation_rows({"i": dict(zip(names, results, strict=True))})["i"]
    # The search in all classes, 10 classes, 100 methods, their types, preparing 156 hooks, and installing them.
    assert [round(result["stackedNs"][0] / 1e6, 3) for result in rows.values()] == list(accumulate([2, 5, 10, 1.5, 5, 50 + 15]))
