from __future__ import annotations

import json
import sys
import threading
from pathlib import Path
from unittest.mock import MagicMock

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "scripts"))

from benchmark_lib import _benchmark, load
from benchmark_lib.load import AppHangs, describe, event_line, load_once


# Or a test would wait for a benchmark that runs on this machine.
@pytest.fixture(autouse=True)
def _own_locks(tmp_path_factory, monkeypatch):
    folder = str(tmp_path_factory.mktemp("locks"))
    monkeypatch.setattr(_benchmark.tempfile, "gettempdir", lambda: folder)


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


HOST = {"device": "host", "results": [{"name": "default", "eventsPerSecond": [2_000_000, 2_500_000]}]}


def run_main(monkeypatch, *options: str) -> int:
    monkeypatch.setattr(sys, "argv", ["benchmark.py load", *options])
    return load.main()


def test_no_device_waits_until_this_computer_is_free(monkeypatch, tmp_path, capsys):
    device_done = threading.Event()
    monkeypatch.setattr(load, "measure_host", lambda: HOST if device_done.wait(10) else None)

    def measure(*_, **__):
        device_done.set()
        return [{"device": "phone", "results": []}], True

    monkeypatch.setattr(load, "measure", measure)
    output = tmp_path / "load.json"

    assert run_main(monkeypatch, "-d", "phone", "-o", str(output)) == 0
    assert [report["device"] for report in json.loads(output.read_text())] == ["host", "phone"]
    assert "| default | 2500 |" in capsys.readouterr().out


def test_this_computer_is_measured_without_a_device(monkeypatch, tmp_path):
    monkeypatch.setattr(load, "measure_host", lambda: HOST)
    monkeypatch.setattr(load, "measure", MagicMock(side_effect=AssertionError("no device is needed")))
    output = tmp_path / "host.json"

    assert run_main(monkeypatch, "--host-only", "-o", str(output)) == 0
    assert json.loads(output.read_text()) == [HOST]
