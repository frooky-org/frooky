from __future__ import annotations

import os
import stat
import threading
from collections.abc import Callable
from contextlib import suppress
from pathlib import Path
from typing import TextIO

from ..events import describe_event
from .event_lines import is_call, parse_event, split_events
from .json_format import format_array_item
from .minimal import minimize_ndjson

# The events hold what the app passes to the hooked functions, e.g. keys and passwords.
_OWNER_ONLY = 0o600


def _open_output(path: Path) -> TextIO:
    # Refuse symlinks and non-regular files so the default output.ndjson cannot clobber files outside the workspace.
    flags = os.O_WRONLY | os.O_CREAT | os.O_APPEND | getattr(os, "O_NOFOLLOW", 0)
    # Checked before os.open too because Windows has no O_NOFOLLOW and for a clearer error than ELOOP.
    if os.path.islink(path):
        raise OSError(f"The output file {path} is a symbolic link, give the file it links to instead")
    fd = os.open(path, flags, _OWNER_ONLY)
    status = os.fstat(fd)
    if not stat.S_ISREG(status.st_mode):
        os.close(fd)
        raise OSError(f"The output file {path} is not a regular file")
    if status.st_nlink > 1:
        os.close(fd)
        raise OSError(f"The output file {path} is a hard link to another file, delete it or give another one")
    # By the descriptor, as the path can be a link by now. Not every file system has permissions, and only the owner can change them.
    if hasattr(os, "fchmod"):
        with suppress(OSError):
            os.fchmod(fd, _OWNER_ONLY)
    return os.fdopen(fd, "a", encoding="utf-8")


class OutputWriter:
    """Thread-safe event writer for NDJSON or, with output_format "json", one JSON array.

    Writes and close() are serialized because Frida calls append() from its own thread even after a timed-out detach;
    close() drops subsequent appends instead of reopening the file. A failed write, e.g. on a full disk, does the same.
    """

    def __init__(
        self,
        output_path: Path,
        minimal: bool = False,
        output_format: str = "ndjson",
        warn: Callable[[str], None] = lambda text: None,
        on_write_error: Callable[[OSError], None] = lambda error: None,
    ):
        self.output_path = output_path
        self.minimal = minimal
        self.output_format = output_format
        self._warn = warn
        self._on_write_error = on_write_error
        # File size up to the last event, where the closing bracket of the array is overwritten; 0 without events.
        self._array_end = 0
        self.event_count = 0
        self.last_event = "Waiting for events..."
        self._file: TextIO | None = None
        self._closed = False
        self._lock = threading.Lock()

    def check_writable(self) -> None:
        """Raises an OSError if the file can't be written. Its events stay."""
        if self.output_path.exists():
            _open_output(self.output_path).close()
        elif not self.output_path.parent.is_dir():
            raise FileNotFoundError(f"The folder {self.output_path.parent} of the output file doesn't exist")
        elif not os.access(self.output_path.parent, os.W_OK):
            raise PermissionError(f"The folder {self.output_path.parent} of the output file isn't writable")

    def open(self) -> None:
        with self._lock:
            self._closed = False
            if self._file is None:
                self._file = _open_output(self.output_path)

    def close(self) -> None:
        with self._lock:
            self._closed = True
            self._close_file()

    def _close_file(self) -> None:
        file, self._file = self._file, None
        if file is not None:
            file.close()

    def __enter__(self) -> OutputWriter:
        self.open()
        return self

    def __exit__(self, *args) -> None:
        self.close()

    def truncate(self) -> None:
        with self._lock:
            # Of the open file, as another user can put another one in its place.
            file = self._file or _open_output(self.output_path)
            try:
                file.flush()
                os.ftruncate(file.fileno(), 0)
                if os.name == "posix" and os.fstat(file.fileno()).st_mode & 0o077:
                    self._warn(f"Other users of this computer can read the output file {self.output_path}, and frooky can't change its permissions")
                if self.output_format == "json":
                    self._array_end = 0
                    file.write("[]\n")
                    file.flush()
            finally:
                if file is not self._file:
                    file.close()

    def append(self, ndjson: str) -> bool:
        if self.minimal:
            ndjson = minimize_ndjson(ndjson)
            if not ndjson:
                return not self._closed
        if self.output_format == "json":
            text = self._format_array_items(ndjson)
        else:
            text = ndjson if ndjson.endswith("\n") else ndjson + "\n"

        with self._lock:
            if self._closed:
                return False
            try:
                if self._file is not None:
                    self._write(self._file, text)
                else:
                    with _open_output(self.output_path) as f:
                        self._write(f, text)
                return True
            except OSError as error:
                self._closed = True
                self._drop_partial_write()
                write_error = error
        self._on_write_error(write_error)
        return False

    def _drop_partial_write(self) -> None:
        # Closing the file tries to write the rest again.
        with suppress(OSError):
            self._close_file()
        if self.output_format == "json":
            with suppress(OSError), _open_output(self.output_path) as file:
                os.ftruncate(file.fileno(), self._array_end)
                file.write("\n]\n" if self._array_end else "[]\n")

    def _format_array_items(self, ndjson: str) -> str:
        lines = split_events(ndjson)
        items = [item for item in map(format_array_item, lines) if item is not None]
        if len(items) < len(lines):
            self._warn(f"Left {len(lines) - len(items)} event(s) out of the output file, because they aren't valid JSON objects")
        return ",\n".join(items)

    def _write(self, file: TextIO, text: str) -> None:
        if self.output_format == "json":
            self._write_array_items(file, text)
        else:
            file.write(text)
            file.flush()

    def _write_array_items(self, file: TextIO, items: str) -> None:
        # The array is closed after every batch, so the file is valid JSON even if frooky gets killed.
        if not items:
            return
        os.ftruncate(file.fileno(), self._array_end)
        file.write((",\n" if self._array_end else "[\n") + items)
        file.flush()
        array_end = os.fstat(file.fileno()).st_size
        file.write("\n]\n")
        file.flush()
        self._array_end = array_end

    def record_events(self, lines: list[str]) -> None:
        self.event_count += sum(map(is_call, lines))
        for line in reversed(lines):
            event = parse_event(line)
            description = describe_event(event)
            if description:
                self.last_event = description
                break
