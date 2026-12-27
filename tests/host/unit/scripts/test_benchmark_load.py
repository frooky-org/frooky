from __future__ import annotations

import sys
import threading
from pathlib import Path
from unittest.mock import MagicMock

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "scripts"))

from benchmark_lib import load
from benchmark_lib.load import AppHangs, describe, event_line, load_once, stress_failure, with_timeout

PASSED = {"name": "native", "calls": 100, "eventsPerCall": 2, "recorded": 150, "dropped": 50, "longestWaitNs": 1e6, "callsAfterwards": 10, "recordedAfterwards": 20}


@pytest.mark.parametrize(
    "changes",
    [{}, {"dropped": 80}, {"reloads": 5, "dropped": 0}, {"eventsPerCall": 0, "recorded": 0, "recordedAfterwards": 0}, {"meanwhile": 3}, {"unloadedEvents": [7, 9]}],
)
def test_stress_passes(changes):
    assert stress_failure(PASSED | changes) is None


@pytest.mark.parametrize(
    ("changes", "failure"),
    [
        ({"error": "the app ended"}, "the app ended"),
        ({"calls": 0}, "never called"),
        ({"dropped": 49}, "1 of 200 events are lost"),
        ({"recorded": 201}, "201 events of 200"),
        ({"reloads": 0}, "0 reloads"),
        ({"reloads": 5, "recorded": 0}, "5 reloads and 0 events"),
        ({"recordedAfterwards": 19}, "after the load"),
        ({"meanwhile": 0}, "no library"),
        ({"unloadedEvents": [7, 0]}, "[7, 0]"),
        ({"longestWaitNs": 3e9}, "waited 3000 ms"),
    ],
)
def test_stress_fails(changes, failure):
    assert failure in stress_failure(PASSED | changes)


def test_describe_shows_the_events_per_second():
    run = {"events": 91_200, "bytes": 24_000_000, "seconds": 2, "dropped": 0}
    assert describe({"name": "native", "runs": [run]}) == "native: 45,600 events/s, 12 MB/s, 0 events dropped"


@pytest.mark.parametrize("batches", [0, 1])
def test_a_load_without_two_batches_of_events_has_no_rate(batches):
    app = MagicMock()

    def send_batches(*_):
        receive = app.script.on.call_args.args[1]
        for _ in range(batches):
            receive({"type": "send", "payload": f"{event_line('text')}\n"}, None)
        return {"calls": batches, "dropped": 0}

    app.exports.load.side_effect = send_batches
    with pytest.raises(AppHangs, match="too few events arrived"):
        load_once(app, 0, {})


@pytest.mark.parametrize(("sent", "lost"), [(4, 0), (3, 1)])
def test_only_calls_count_as_events(monkeypatch, sent, lost):
    monkeypatch.setattr(load, "ARRIVAL_TIMEOUT", 0)
    app = MagicMock()
    hook = event_line("text").replace('"type":"call"', '"type":"hook"')
    assert hook != event_line("text")

    def send_batches(*_):
        receive = app.script.on.call_args.args[1]
        receive({"type": "send", "payload": f"{hook}\n"}, None)
        for _ in range(sent):
            receive({"type": "send", "payload": f"{event_line('text')}\n"}, None)
        return {"calls": 4, "dropped": 0}

    app.exports.load.side_effect = send_batches
    assert load_once(app, 0, {})["lost"] == lost


def test_with_timeout_returns_the_result_or_raises_the_error():
    assert with_timeout(lambda: 1, 5) == 1
    with pytest.raises(ZeroDivisionError):
        with_timeout(lambda: 1 / 0, 5)


def test_with_timeout_leaves_a_call_that_never_returns():
    with pytest.raises(AppHangs, match=r"no result after 0\.01 s"):
        with_timeout(threading.Event().wait, 0.01)
