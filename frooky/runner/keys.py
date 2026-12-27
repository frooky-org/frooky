from __future__ import annotations

import os
import sys
import threading
from collections.abc import Callable


def _runs_in_background(terminal: int) -> bool:
    try:
        return os.tcgetpgrp(terminal) != os.getpgrp()
    except OSError:
        # Not the terminal that controls this process.
        return False


class KeyListener:
    """Reads single key presses in cbreak mode on a background thread (Ctrl+C still raises KeyboardInterrupt). No-op when stdin is not a TTY."""

    def __init__(self, on_key: Callable[[str], None]):
        self._on_key = on_key
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._restore_terminal: Callable[[], None] | None = None

    @property
    def active(self) -> bool:
        return self._thread is not None

    def start(self) -> None:
        try:
            if not sys.stdin.isatty():
                return
        except (AttributeError, ValueError):
            return
        if sys.platform == "win32":
            target = self._read_windows
        else:
            import termios
            import tty

            fd = sys.stdin.fileno()
            # The kernel stops a process in the background, e.g. `frooky ... &`, that changes the terminal.
            if _runs_in_background(fd):
                return
            old_attrs = termios.tcgetattr(fd)
            tty.setcbreak(fd)
            # After Ctrl+Z and `bg`, the shell has restored it.
            self._restore_terminal = lambda: None if _runs_in_background(fd) else termios.tcsetattr(fd, termios.TCSADRAIN, old_attrs)
            target = self._read_posix
        self._thread = threading.Thread(target=target, name="frooky-keys", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=1)
            self._thread = None
        if self._restore_terminal is not None:
            self._restore_terminal()
            self._restore_terminal = None

    def _read_posix(self) -> None:
        import select

        fd = sys.stdin.fileno()
        while not self._stop.is_set():
            readable, _, _ = select.select([fd], [], [], 0.2)
            if readable and _runs_in_background(fd):
                # The key is for the shell.
                self._stop.wait(0.2)
            elif readable:
                data = os.read(fd, 32)
                if not data:
                    return
                # A function or arrow key sends several characters, e.g. F2 `ESC O Q`.
                if data.startswith(b"\x1b"):
                    continue
                for key in data.decode(errors="ignore"):
                    self._on_key(key)

    def _read_windows(self) -> None:
        import msvcrt

        while not self._stop.is_set():
            if msvcrt.kbhit():  # pyright: ignore[reportAttributeAccessIssue]
                key = msvcrt.getwch()  # pyright: ignore[reportAttributeAccessIssue]
                # A function or arrow key sends this and then its code: https://docs.python.org/3/library/msvcrt.html#msvcrt.getch
                if key in ("\x00", "\xe0"):
                    msvcrt.getwch()  # pyright: ignore[reportAttributeAccessIssue]
                else:
                    self._on_key(key)
            else:
                self._stop.wait(0.1)
