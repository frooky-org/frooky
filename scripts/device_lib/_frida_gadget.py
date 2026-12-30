from __future__ import annotations

import contextlib
import select
import socket
import ssl
import threading
import time
from collections.abc import Callable
from typing import TYPE_CHECKING, Any

from device_lib._device import Device, parse_host_port
from device_lib._device_config import FridaCredentials, frida_credentials
from device_lib._ios_host_discovery import GADGET_DEFAULT_PORT

if TYPE_CHECKING:
    import frida

# Seconds to wait for Gadget TCP port after Appium launches the app.
GADGET_PORT_TIMEOUT = 30
LOCAL_HOSTS = ("127.0.0.1", "localhost", "::1", "host.docker.internal")
FRIDA_PROBE_TIMEOUT = 3.0
FRIDA_RPC_TIMEOUT = 5.0
# The app was built with others than those of frooky-devices.yaml, or without.
OTHER_CREDENTIALS = "other token or certificate in the app"
# In the errors of Frida: a wrong token, none, one that the app doesn't require, and another certificate.
REJECTIONS = ("incorrect token", "authentication required", "authentication not expected", "unacceptable TLS certificate")
READ_IOS_BUNDLE_ID_JS = """
rpc.exports.bundleId = () => {
  if (Process.platform !== "darwin") return null;
  const getMain = new NativeFunction(Module.getGlobalExportByName("CFBundleGetMainBundle"), "pointer", []);
  const getId = new NativeFunction(Module.getGlobalExportByName("CFBundleGetIdentifier"), "pointer", ["pointer"]);
  const getCStr = new NativeFunction(Module.getGlobalExportByName("CFStringGetCString"), "bool", ["pointer", "pointer", "long", "uint32"]);
  const main = getMain();
  if (main.isNull()) return null;
  const cfId = getId(main);
  if (cfId.isNull()) return null;
  const buf = Memory.alloc(256);
  return getCStr(cfId, buf, 256, 0x08000100) ? buf.readUtf8String() : null;
};
"""


def gadget_credentials(address: str) -> FridaCredentials:
    """Those of frooky-devices.yaml, or none for a local Gadget that is open. Ask while the app runs."""
    credentials = frida_credentials()
    # An app that was built for the network requires them over USB too, whose relay has a local address.
    if credentials.options() and parse_host_port(address)[0] in LOCAL_HOSTS and _answer(address, GADGET_DEFAULT_PORT, 1.0, tls=False) == "open":
        return FridaCredentials()
    return credentials


def add_gadget_device(address: str) -> frida.Device:
    import frida

    return frida.get_device_manager().add_remote_device(address, **gadget_credentials(address).options())


def tcp_reachable(address: str, default_port: int = GADGET_DEFAULT_PORT, timeout: float = 2.0) -> bool:
    host, port = parse_host_port(address, default_port)
    try:
        with socket.create_connection((host, port), timeout=timeout) as sock:
            # Docker Desktop's host.docker.internal proxy completes the TCP handshake in the VM
            # before dialing the host port and closes with EOF immediately on ECONNREFUSED.
            readable, _, _ = select.select([sock], [], [], min(timeout, 0.2))
            if readable:
                return len(sock.recv(1, socket.MSG_PEEK)) > 0
            return True
    except OSError:
        return False


def _with_tls(sock: socket.socket) -> socket.socket:
    # Only whether something answers: Frida compares the certificate before it sends the token.
    context = ssl.create_default_context()
    context.check_hostname = False
    context.verify_mode = ssl.CERT_NONE
    return context.wrap_socket(sock)


def _answer(address: str, default_port: int, timeout: float, tls: bool) -> str:
    """Also `failed`: something listens, but doesn't speak this protocol."""
    host, port = parse_host_port(address, default_port)
    try:
        sock = socket.create_connection((host, port), timeout=timeout)
    except TimeoutError:
        return "unresponsive"
    except OSError:
        return "closed"
    with sock:
        try:
            sock.settimeout(timeout)
            if tls:
                sock = _with_tls(sock)
            sock.sendall((f"GET /ws HTTP/1.1\r\nHost: {host}:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n").encode("ascii"))
            return "open" if sock.recv(256) else "failed"
        except TimeoutError:
            return "unresponsive"
        except OSError:
            return "failed"
        finally:
            sock.close()


def _probe_frida_websocket(address: str, default_port: int = GADGET_DEFAULT_PORT, timeout: float = 2.0) -> str:
    """`open`, `closed`, `unresponsive`, or `mismatch` if only one side uses TLS: Frida would then wait forever."""
    tls = gadget_credentials(address).certificate is not None
    state = _answer(address, default_port, timeout, tls)
    if state in ("open", "closed"):
        return state
    # A server with TLS closes a connection without TLS, and one without TLS never answers a handshake.
    if (tls or state == "failed") and _answer(address, default_port, timeout, not tls) == "open":
        return "mismatch"
    return "closed" if state == "failed" else state


def frida_port_state(address: str, default_port: int = GADGET_DEFAULT_PORT, timeout: float = 2.0) -> str:
    return _probe_frida_websocket(address, default_port=default_port, timeout=timeout)


def _run_frida_with_timeout[T](timeout: float, fn: Callable[[], T], *, remote_address: str | None = None) -> T:
    import frida

    cancellable = frida.Cancellable()
    timed_out = False

    def cancel() -> None:
        nonlocal timed_out
        timed_out = True
        cancellable.cancel()

    timer = threading.Timer(timeout, cancel)
    timer.daemon = True
    timer.start()
    try:
        with cancellable:
            return fn()
    except Exception as err:
        if timed_out:
            if remote_address:
                with contextlib.suppress(Exception):
                    frida.get_device_manager().remove_remote_device(remote_address)
            raise TimeoutError(f"Frida operation timed out after {timeout:.1f}s") from err
        raise
    finally:
        timer.cancel()


def wait_for_tcp_closed(address: str, timeout: float = 15.0, default_port: int = GADGET_DEFAULT_PORT) -> bool:
    deadline = time.monotonic() + timeout
    while (remaining := deadline - time.monotonic()) > 0:
        # Through Docker's NAT, a closed port on a tethered iPhone can take just over 1 s to refuse.
        if _probe_frida_websocket(address, default_port=default_port, timeout=min(2.0, remaining)) == "closed":
            return True
        time.sleep(min(0.2, max(0.0, deadline - time.monotonic())))
    return False


def frida_gadget_ready(address: str, target: str = "Gadget", default_port: int = GADGET_DEFAULT_PORT) -> bool:
    if _probe_frida_websocket(address, default_port=default_port, timeout=1.0) != "open":
        return False
    try:

        def query() -> bool:
            remote = add_gadget_device(address)
            return target in {proc.name for proc in remote.enumerate_processes()}

        return _run_frida_with_timeout(FRIDA_PROBE_TIMEOUT, query, remote_address=address)
    except Exception:
        return False


def frida_gadget_bundle_id(address: str, target: str = "Gadget", default_port: int = GADGET_DEFAULT_PORT) -> str | None:
    if _probe_frida_websocket(address, default_port=default_port, timeout=1.0) != "open":
        return None
    session = None
    try:

        def read_bundle_id() -> str | None:
            nonlocal session
            remote = add_gadget_device(address)
            session = remote.attach(target)
            script = session.create_script(READ_IOS_BUNDLE_ID_JS)
            script.load()
            return script.exports_sync.bundle_id()

        return _run_frida_with_timeout(FRIDA_RPC_TIMEOUT, read_bundle_id, remote_address=address)
    except Exception:
        return None
    finally:
        if session is not None:
            with contextlib.suppress(Exception):
                session.detach()


def wait_for_frida_gadget(address: str, target: str = "Gadget", timeout: float = GADGET_PORT_TIMEOUT, default_port: int = GADGET_DEFAULT_PORT) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if frida_gadget_ready(address, target=target, default_port=default_port):
            return True
        time.sleep(0.25)
    return False


def why_not_ready(address: str, target: str = "Gadget") -> str:
    """For an error about a Gadget that `frida_gadget_ready()` doesn't reach."""
    probed = probe_remote_frida(Device(id=address, platform="ios", kind="device", frida_mode="gadget", frida_host=address, frida_target=target))
    advice = "build and install it again" if probed.state == OTHER_CREDENTIALS else "is the app open?"
    return f"{probed.state}: {advice}"


def probe_remote_frida(device: Device) -> Device:
    if not device.frida_host:
        return device
    ws_state = _probe_frida_websocket(device.frida_host, timeout=2.0)
    if ws_state == "closed":
        device.state = "offline (port closed)"
        return device
    if ws_state == "unresponsive":
        device.state = "unresponsive (timeout)"
        return device
    if ws_state == "mismatch":
        device.state = OTHER_CREDENTIALS
        return device
    try:
        host_addr = device.frida_host

        def query() -> tuple[dict[str, Any], list[str]]:
            remote = add_gadget_device(host_addr)
            return remote.query_system_parameters(), [p.name for p in remote.enumerate_processes()]

        params, procs = _run_frida_with_timeout(FRIDA_PROBE_TIMEOUT, query, remote_address=host_addr)
        os_info = params.get("os", {})
        device.os_version = device.os_version or str(os_info.get("version", ""))
        device.arch = device.arch or str(params.get("arch", ""))
        device.name = device.name or str(params.get("name", ""))
        target = device.frida_target or "Gadget"
        device.state = f"ready ({target})" if target in procs else f"connected ({', '.join(procs) or 'no process'})"
    except TimeoutError:
        device.state = "unresponsive (timeout)"
    except Exception as err:
        rejected = any(reason in str(err) for reason in REJECTIONS)
        device.state = OTHER_CREDENTIALS if rejected else f"frida error: {type(err).__name__}"
    return device
