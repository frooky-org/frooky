import json
import os
import sys
import threading
from contextlib import contextmanager
from unittest.mock import MagicMock

import pytest

from frooky.runner.output import OutputWriter


class TestOutputWriter:
    def test_truncate_creates_empty_file(self, tmp_path):
        output_path = tmp_path / "out.json"
        output_path.write_text("stale content")
        writer = OutputWriter(output_path)

        writer.truncate()

        assert output_path.read_text(encoding="utf-8") == ""

    def test_append_ends_an_event_without_line_break_with_one(self, tmp_path):
        writer = OutputWriter(tmp_path / "out.json")

        writer.append('{"module": "libc.so", "symbol": "strcpy"}')

        assert writer.output_path.read_text(encoding="utf-8") == '{"module": "libc.so", "symbol": "strcpy"}\n'

    def test_append_writes_raw_ndjson_string(self, tmp_path):
        writer = OutputWriter(tmp_path / "out.json")
        raw = '{"module": "libc.so", "symbol": "strcpy"}\n{"module": "libc.so", "symbol": "memcpy"}\n'

        writer.append(raw)

        lines = writer.output_path.read_text(encoding="utf-8").splitlines()
        assert len(lines) == 2
        assert json.loads(lines[0]) == {"module": "libc.so", "symbol": "strcpy"}
        assert json.loads(lines[1]) == {"module": "libc.so", "symbol": "memcpy"}

    def test_append_is_additive(self, tmp_path):
        writer = OutputWriter(tmp_path / "out.json")

        writer.append(json.dumps({"a": 1}))
        writer.append(json.dumps({"b": 2}))

        lines = writer.output_path.read_text(encoding="utf-8").splitlines()
        assert len(lines) == 2
        assert json.loads(lines[0]) == {"a": 1}
        assert json.loads(lines[1]) == {"b": 2}

    def test_open_close_persistent_file_handle(self, tmp_path):
        output_path = tmp_path / "out.json"
        writer = OutputWriter(output_path)

        writer.open()
        writer.append(json.dumps({"a": 1}))
        writer.append(json.dumps({"b": 2}))
        writer.close()

        lines = output_path.read_text(encoding="utf-8").splitlines()
        assert len(lines) == 2
        assert json.loads(lines[0]) == {"a": 1}
        assert json.loads(lines[1]) == {"b": 2}

    def test_context_manager(self, tmp_path):
        output_path = tmp_path / "out.json"
        with OutputWriter(output_path) as writer:
            writer.append(json.dumps({"x": 10}))

        lines = output_path.read_text(encoding="utf-8").splitlines()
        assert len(lines) == 1
        assert json.loads(lines[0]) == {"x": 10}

    def test_truncate_while_open_reopens_file(self, tmp_path):
        output_path = tmp_path / "out.json"
        writer = OutputWriter(output_path)

        writer.open()
        writer.append(json.dumps({"old": 1}))
        writer.truncate()
        writer.append(json.dumps({"new": 2}))
        writer.close()

        lines = output_path.read_text(encoding="utf-8").splitlines()
        assert len(lines) == 1
        assert json.loads(lines[0]) == {"new": 2}

    def test_record_events_updates_count_and_last_event(self, tmp_path):
        writer = OutputWriter(tmp_path / "out.json")
        lines = [
            '{"id":"1","timestamp":"t","type":"call","kind":"native","module":"libc.so","symbol":"strcpy"}',
            '{"id":"2","timestamp":"t","type":"call","kind":"java","javaClass":"com.example.Foo","method":"bar"}',
            '{"id":"3","timestamp":"t","type":"hook","state":"hooked","kind":"java","javaClass":"com.example.Foo","method":"bar"}',
            "not json",
        ]

        writer.record_events(lines)

        assert writer.event_count == 2
        assert writer.last_event == "com.example.Foo.bar"

    def test_append_after_close_drops_events_without_reopening_the_file(self, tmp_path):
        output_path = tmp_path / "out.json"
        writer = OutputWriter(output_path)
        writer.open()
        writer.close()
        output_path.unlink()

        assert writer.append(json.dumps({"late": 1})) is False
        assert not output_path.exists()

    def test_open_after_close_writes_again(self, tmp_path):
        writer = OutputWriter(tmp_path / "out.json")
        writer.open()
        writer.close()

        writer.open()
        assert writer.append(json.dumps({"a": 1})) is True
        writer.close()

        assert writer.output_path.read_text(encoding="utf-8") == '{"a": 1}\n'

    def test_close_while_other_threads_append(self, tmp_path):
        output_path = tmp_path / "out.json"
        writer = OutputWriter(output_path)
        writer.open()
        start = threading.Barrier(5)
        stop = threading.Event()
        dropped = threading.Semaphore(0)
        errors = []

        def append_until_stopped(n):
            start.wait()
            i = 0
            while not stop.is_set():
                try:
                    if not writer.append(json.dumps({"thread": n, "i": i, "padding": "x" * 200})):
                        dropped.release()
                except Exception as e:
                    errors.append(e)
                    return
                i += 1

        threads = [threading.Thread(target=append_until_stopped, args=(n,)) for n in range(4)]
        for thread in threads:
            thread.start()
        start.wait()
        while output_path.stat().st_size < 100_000 and not errors:
            pass
        writer.close()
        content_at_close = output_path.read_text(encoding="utf-8")
        for _ in range(100):
            assert dropped.acquire(timeout=5)
        stop.set()
        for thread in threads:
            thread.join()

        assert errors == []
        assert output_path.read_text(encoding="utf-8") == content_at_close
        lines = content_at_close.splitlines()
        assert lines and all(json.loads(line)["padding"] == "x" * 200 for line in lines)


@contextmanager
def file_size_limit(size):
    import resource

    limits = resource.getrlimit(resource.RLIMIT_FSIZE)
    resource.setrlimit(resource.RLIMIT_FSIZE, (size, limits[1]))
    try:
        yield
    finally:
        resource.setrlimit(resource.RLIMIT_FSIZE, limits)


@pytest.mark.skipif(sys.platform == "win32", reason="limits the size of a file, which only POSIX has")
class TestFailedWrite:
    @pytest.mark.parametrize("is_open", [True, False])
    @pytest.mark.parametrize("output_format", ["ndjson", "json"])
    def test_reports_it_once_and_keeps_the_events_before(self, tmp_path, output_format, is_open):
        errors = []
        writer = OutputWriter(tmp_path / "out", output_format=output_format, on_write_error=errors.append)
        writer.truncate()
        if is_open:
            writer.open()
        writer.append(json.dumps({"n": 1}))

        with file_size_limit(200):
            writer.append(json.dumps({"n": 2, "padding": "x" * 300}))
        writer.append(json.dumps({"n": 3}))
        writer.close()

        assert [type(error) for error in errors] == [OSError]
        text = writer.output_path.read_text(encoding="utf-8")
        if output_format == "json":
            assert json.loads(text) == [{"n": 1}]
        else:
            first, partial = text.splitlines()
            assert json.loads(first) == {"n": 1}
            assert partial.startswith('{"n": 2')

    def test_leaves_a_valid_array_if_only_its_end_fails(self, tmp_path):
        writer = OutputWriter(tmp_path / "out", output_format="json")
        writer.truncate()
        writer.append(json.dumps({"n": 1}))
        size = writer.output_path.stat().st_size

        # The second event has the size of the first one, and nothing is left for the end of the array.
        with file_size_limit(2 * (size - len("\n]\n"))):
            writer.append(json.dumps({"n": 2}))

        assert json.loads(writer.output_path.read_text(encoding="utf-8")) == [{"n": 1}]

    def test_leaves_an_empty_array_if_the_first_event_fails(self, tmp_path):
        writer = OutputWriter(tmp_path / "out", output_format="json")
        writer.truncate()

        with file_size_limit(200):
            writer.append(json.dumps({"padding": "x" * 300}))

        assert json.loads(writer.output_path.read_text(encoding="utf-8")) == []


class TestCheckWritable:
    def test_changes_nothing(self, tmp_path):
        existing, missing = tmp_path / "old.ndjson", tmp_path / "new.ndjson"
        existing.write_text("old\n")

        OutputWriter(existing).check_writable()
        OutputWriter(missing).check_writable()

        assert existing.read_text() == "old\n"
        assert not missing.exists()

    def test_reports_a_missing_folder(self, tmp_path):
        with pytest.raises(OSError, match="doesn't exist"):
            OutputWriter(tmp_path / "missing" / "out.ndjson").check_writable()

    @pytest.mark.skipif(sys.platform == "win32" or getattr(os, "geteuid", lambda: 0)() == 0, reason="needs a user whom permissions apply to")
    def test_reports_a_folder_that_is_not_writable(self, tmp_path):
        tmp_path.chmod(0o500)
        try:
            with pytest.raises(OSError, match="isn't writable"):
                OutputWriter(tmp_path / "out.ndjson").check_writable()
        finally:
            tmp_path.chmod(0o700)


class TestOutputFileSafety:
    @pytest.mark.skipif(sys.platform == "win32", reason="Windows has other permissions")
    @pytest.mark.parametrize("exists", [False, True])
    def test_only_the_owner_can_read_it(self, tmp_path, exists):
        path = tmp_path / "output.ndjson"
        if exists:
            path.touch()
            path.chmod(0o644)
        writer = OutputWriter(path)

        writer.truncate()
        writer.append("{}")

        assert path.stat().st_mode & 0o777 == 0o600

    @pytest.mark.skipif(sys.platform == "win32", reason="Windows has other permissions")
    def test_warns_if_others_can_still_read_it(self, tmp_path, monkeypatch):
        path = tmp_path / "output.ndjson"
        path.touch()
        path.chmod(0o644)
        monkeypatch.setattr(os, "fchmod", MagicMock(side_effect=PermissionError))
        warn = MagicMock()

        OutputWriter(path, warn=warn).truncate()

        warn.assert_called_once()
        assert "Other users of this computer can read" in warn.call_args.args[0]

    def test_does_not_follow_a_symbolic_link(self, tmp_path):
        target = tmp_path / "bashrc"
        target.write_text("keep me\n")
        link = tmp_path / "output.ndjson"
        link.symlink_to(target)
        writer = OutputWriter(link)

        with pytest.raises(OSError, match="symbolic link"):
            writer.truncate()

        assert target.read_text() == "keep me\n"

    def test_does_not_write_through_a_hard_link(self, tmp_path):
        target = tmp_path / "bashrc"
        target.write_text("keep me\n")
        link = tmp_path / "output.ndjson"
        os.link(target, link)

        with pytest.raises(OSError, match="hard link"):
            OutputWriter(link).truncate()

        assert target.read_text() == "keep me\n"

    @pytest.mark.skipif(sys.platform == "win32", reason="Windows can't rename an open file")
    def test_keeps_writing_into_the_file_it_opened_if_another_one_takes_its_name(self, tmp_path):
        path = tmp_path / "output.ndjson"
        path.write_text("old\n")

        with OutputWriter(path) as writer:
            own_file = path.rename(tmp_path / "renamed.ndjson")
            path.write_text("of another user\n")
            writer.truncate()
            writer.append('{"a": 1}')

        assert path.read_text() == "of another user\n"
        assert own_file.read_text() == '{"a": 1}\n'

    def test_refuses_a_directory(self, tmp_path):
        with pytest.raises(OSError):
            OutputWriter(tmp_path).truncate()

    def test_truncates_a_regular_file(self, tmp_path):
        path = tmp_path / "output.ndjson"
        path.write_text("old\n")
        writer = OutputWriter(path)

        writer.truncate()
        writer.append(json.dumps({"a": 1}))

        assert path.read_text() == '{"a": 1}\n'
