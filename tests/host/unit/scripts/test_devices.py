from __future__ import annotations

import argparse
import http.client
import json
import runpy
import socket
import subprocess
import sys
import tempfile
import threading
import urllib.error
from email.message import Message
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import MagicMock, patch

import devices as devices_cli
import pytest
import urllib3
from device_lib import (
    _appium,
    _device,
    _device_apps,
    _device_config,
    _device_selection,
    _device_tests,
    _devices,
    _frida_gadget,
    _ios_host_discovery,
    _wda_bridge,
)
from selenium.common.exceptions import WebDriverException
from urllib3.exceptions import HTTPError

SCRIPTS = Path(__file__).resolve().parents[4] / "scripts"


@pytest.fixture(autouse=True)
def device_config(tmp_path, monkeypatch):
    monkeypatch.delenv("ANDROID_SERIAL", raising=False)
    path = tmp_path / "frooky-devices.yaml"
    with patch.object(_device_config, "DEVICE_CONFIG_PATH", path):
        yield path


def parse_args(*argv: str) -> argparse.Namespace:
    return devices_cli.build_parser().parse_args(argv)


def http_response(body: bytes) -> MagicMock:
    response = MagicMock(status=200)
    response.__enter__.return_value = response
    response.read.return_value = body
    return response


class TestSelectionAndShorthands:
    def test_selects_shorthand_targets_and_enriches_adhoc_wifi_frida_host(self):
        sim = _device.Device(
            id="SIM-UDID-1",
            platform="ios",
            kind="simulator",
            frida_mode="gadget",
            frida_host="host.docker.internal:27042",
            appium_udid="SIM-UDID-1",
        )
        phone = _device.Device(
            id="00008110-0011223344556677",
            platform="ios",
            kind="device",
            frida_mode="gadget",
            frida_host="host.docker.internal:27043",
            appium_udid="00008110-0011223344556677",
            team_id="AB12CD34EF",
        )

        with patch.object(_device_selection, "discover_devices", return_value=[sim, phone]):
            args_sim = argparse.Namespace(devices=["ios-simulator"], platform=None, appium=None, frida_host=None, all=False)
            assert _device_selection.select_devices(args_sim, default_all=False, probe_remote=False) == [sim]

            args_dev = argparse.Namespace(devices=["ios-device"], platform=None, appium=None, frida_host=None, all=False)
            assert _device_selection.select_devices(args_dev, default_all=False, probe_remote=False) == [phone]

            args_wifi = argparse.Namespace(
                devices=None,
                platform="ios",
                kind="device",
                frida_host="192.0.2.50",
                frida_target="Gadget",
                udid=None,
                team_id=None,
                bundle_id=None,
                appium=None,
                all=False,
            )
            [adhoc] = _device_selection.select_devices(args_wifi, default_all=False, probe_remote=False)

        assert adhoc.frida_host == "192.0.2.50:27042"
        assert adhoc.appium_udid == "00008110-0011223344556677"
        assert adhoc.team_id == "AB12CD34EF"
        env = _device_tests._integration_env(adhoc, "http://host.docker.internal:4723")
        assert env["DEVICE_UDID"] == "00008110-0011223344556677"
        assert env["IOS_TEAM_ID"] == "AB12CD34EF"
        assert env["IOS_FRIDA_HOST"] == "192.0.2.50:27042"
        assert env["IOS_FRIDA_TARGET"] == "Gadget"
        assert env["IOS_WDA_URL"] == "http://192.0.2.50:8100"

    def test_rejects_ambiguous_shorthand(self):
        emu1 = _device.Device(id="emulator-5554", platform="android", kind="emulator", frida_mode="server")
        emu2 = _device.Device(id="emulator-5556", platform="android", kind="emulator", frida_mode="server")
        with (
            patch.object(_device_selection, "discover_devices", return_value=[emu1, emu2]),
            pytest.raises(SystemExit, match="Ambiguous device shorthand 'emulator'"),
        ):
            args = argparse.Namespace(devices=["emulator"], platform=None, appium=None, frida_host=None, all=False)
            _device_selection.select_devices(args, default_all=False, probe_remote=False)

    def select(self, *argv: str) -> list[_device.Device]:
        return _device_selection.select_devices(parse_args("test-agent", *argv), default_all=False)

    @pytest.mark.parametrize("selection", [[], ["-a"], ["-d", "PHONE"]])
    def test_team_and_bundle_id_win_over_those_of_a_discovered_device(self, selection):
        phone = _device.Device(id="PHONE", platform="ios", kind="device", frida_mode="gadget", team_id="DETECTED", bundle_id=_device.DEFAULT_IOS_BUNDLE_ID)

        with patch.object(_device_selection, "discover_devices", return_value=[phone]):
            [device] = self.select(*selection)
            assert (device.team_id, device.bundle_id) == ("DETECTED", _device.DEFAULT_IOS_BUNDLE_ID)
            [device] = self.select(*selection, "--team-id", "AB12CD34EF", "--bundle-id", "a.b")
            assert (device.team_id, device.bundle_id) == ("AB12CD34EF", "a.b")

    def test_unknown_android_serial_does_not_select_another_device(self, monkeypatch):
        emulator, phone = (_device.android_device(serial, serial) for serial in ("emulator-5554", "R5CT10"))
        simulator = _device.Device(id="SIM", platform="ios", kind="simulator", frida_mode="local")
        monkeypatch.setenv("ANDROID_SERIAL", "R5CT10")

        with patch.object(_device_selection, "discover_devices", return_value=[emulator, phone]):
            assert self.select() == [phone]
        with patch.object(_device_selection, "discover_devices", return_value=[emulator]):
            with pytest.raises(SystemExit, match=r"\$ANDROID_SERIAL: R5CT10 \(available: emulator-5554\)"):
                self.select()
            assert self.select("-d", "emulator-5554") == [emulator]
        with patch.object(_device_selection, "discover_devices", return_value=[simulator]):
            assert self.select("--platform", "ios") == [simulator]

    def test_phone_without_usb_permissions_is_only_taken_if_asked_for(self):
        emulator, phone, forbidden = (_device.android_device(serial, serial) for serial in ("emulator-5554", "R5CT10", "R5CT20"))
        forbidden.state = "no permissions; see [http://developer.android.com/tools/device.html]"

        with patch.object(_device_selection, "discover_devices", return_value=[emulator, forbidden]):
            assert self.select() == [emulator]
            assert self.select("-a") == [emulator, forbidden]
            assert self.select("-d", "R5CT20") == [forbidden]
        with patch.object(_device_selection, "discover_devices", return_value=[phone, forbidden]):
            assert self.select("-d", "android-device") == [phone]
        with patch.object(_device_selection, "discover_devices", return_value=[forbidden]):
            assert self.select() == []


class FakeDriver:
    def __init__(self, active: str, states: dict[str, list[int]] | None = None):
        self.active = active
        self.states = {app: list(seq) for app, seq in (states or {}).items()}
        self.terminated: list[str] = []
        self.activated: list[str] = []
        self.closed = False

    def execute_script(self, script: str):
        assert script == "mobile: activeAppInfo"
        return {"bundleId": self.active}

    def query_app_state(self, app_id: str) -> int:
        if seq := self.states.get(app_id):
            return seq.pop(0) if len(seq) > 1 else seq[0]
        return 4 if app_id == self.active else 1

    def terminate_app(self, app_id: str):
        self.terminated.append(app_id)
        if app_id == self.active:
            self.active = ""
            return
        if app_id not in self.states:
            raise WebDriverException("not running")

    def activate_app(self, app_id: str):
        self.activated.append(app_id)
        self.active = app_id

    def quit(self):
        self.closed = True


class TestAppiumRestartGadget:
    def test_stops_all_ios_target_apps_passes_xcode_org_id_and_waits_for_gadget(self):
        device = _device.Device(
            id="ios-phone",
            platform="ios",
            kind="device",
            frida_mode="gadget",
            frida_host="192.0.2.50:27042",
            appium_udid="00008110-0011223344556677",
            team_id="AB12CD34EF",
        )
        driver = FakeDriver("value_passing.frooky.target.app")

        with (
            patch("appium.webdriver.Remote", return_value=driver) as remote,
            patch.object(_appium, "wait_for_tcp_closed", return_value=True) as wait_closed,
            patch.object(_appium, "wait_for_frida_gadget", return_value=True) as wait_gadget,
            patch.object(_appium, "frida_gadget_bundle_id", return_value="value_passing_release.frooky.target.app") as gadget_id,
        ):
            _appium.appium_restart_app(
                "http://host.docker.internal:4723",
                device,
                "value_passing_release.frooky.target.app",
            )

        session_caps = remote.call_args.kwargs["options"].to_capabilities()
        assert session_caps["appium:xcodeOrgId"] == "AB12CD34EF"
        assert session_caps["appium:xcodeSigningId"] == "Apple Development"
        assert session_caps["appium:updatedWDABundleId"] == "frooky.ab12cd34ef.WebDriverAgentRunner"
        assert session_caps["appium:allowProvisioningDeviceRegistration"] is True
        assert {"value_passing.frooky.target.app", "value_passing_release.frooky.target.app"} <= set(driver.terminated)
        assert driver.activated == ["value_passing_release.frooky.target.app"]
        assert driver.closed
        wait_closed.assert_called_once_with("192.0.2.50:27042")
        wait_gadget.assert_called_once_with("192.0.2.50:27042", target="Gadget", timeout=_frida_gadget.GADGET_PORT_TIMEOUT)
        gadget_id.assert_called_once_with("192.0.2.50:27042", target="Gadget")

    def test_retries_when_first_launch_leaves_gadget_unresponsive_or_wrong_bundle(self):
        device = _device.Device(
            id="ios-sim",
            platform="ios",
            kind="simulator",
            frida_mode="gadget",
            frida_host="host.docker.internal:27042",
        )
        driver = FakeDriver("value_passing.frooky.target.app")

        with (
            patch("appium.webdriver.Remote", return_value=driver),
            patch.object(_appium, "wait_for_tcp_closed", return_value=True),
            patch.object(_appium, "wait_for_frida_gadget", return_value=True),
            patch.object(
                _appium,
                "frida_gadget_bundle_id",
                side_effect=["value_passing_release.frooky.target.app", "value_passing.frooky.target.app"],
            ) as gadget_id,
        ):
            _appium.appium_restart_app("http://host.docker.internal:4723", device, "value_passing.frooky.target.app")

        assert len(driver.activated) == 2
        assert gadget_id.call_count == 2

    def test_terminates_non_target_app_holding_gadget_port(self):
        device = _device.Device(
            id="ios-phone",
            platform="ios",
            kind="device",
            frida_mode="gadget",
            frida_host="192.0.2.50:27042",
        )
        driver = FakeDriver("frida_test.target.app")

        with (
            patch("appium.webdriver.Remote", return_value=driver),
            patch.object(_appium, "wait_for_tcp_closed", side_effect=[False, True]) as wait_closed,
            patch.object(_appium, "wait_for_frida_gadget", return_value=True),
            patch.object(
                _appium,
                "frida_gadget_bundle_id",
                side_effect=["frida_test.target.app", "value_passing.frooky.target.app"],
            ),
        ):
            _appium.appium_restart_app("http://host.docker.internal:4723", device, "value_passing.frooky.target.app")

        assert "frida_test.target.app" in driver.terminated
        assert driver.activated == ["value_passing.frooky.target.app"]
        assert wait_closed.call_count == 2

    def test_waits_for_background_apps_to_exit_and_stops_multiple_gadget_holders(self):
        device = _device.Device(
            id="ios-phone",
            platform="ios",
            kind="device",
            frida_mode="gadget",
            frida_host="192.0.2.50:27042",
        )
        driver = FakeDriver(
            "com.acme.foreground",
            states={
                "value_passing_release.frooky.target.app": [2, 1],
                "app.holder.two": [2, 1],
            },
        )

        with (
            patch("appium.webdriver.Remote", return_value=driver),
            patch.object(_appium.time, "sleep"),
            patch.object(_appium, "wait_for_tcp_closed", side_effect=[False, False, True]) as wait_closed,
            patch.object(_appium, "wait_for_frida_gadget", return_value=True),
            patch.object(
                _appium,
                "frida_gadget_bundle_id",
                side_effect=["app.holder.one", "app.holder.two", "value_passing.frooky.target.app"],
            ),
        ):
            _appium.appium_restart_app("http://host.docker.internal:4723", device, "value_passing.frooky.target.app")

        assert "com.acme.foreground" not in driver.terminated
        assert driver.terminated.count("value_passing_release.frooky.target.app") == 2
        assert driver.terminated.count("app.holder.two") == 2
        assert {"app.holder.one", "app.holder.two"} <= set(driver.terminated)
        assert driver.activated == ["value_passing.frooky.target.app"]
        assert wait_closed.call_count == 3

    def test_reports_timed_out_gadget_port_when_suspended_holder_cannot_be_queried(self):
        device = _device.Device(
            id="ios-phone",
            platform="ios",
            kind="device",
            frida_mode="gadget",
            frida_host="192.0.2.50:27042",
        )
        driver = FakeDriver("com.apple.springboard")

        with (
            patch("appium.webdriver.Remote", return_value=driver),
            patch.object(_appium, "wait_for_tcp_closed", return_value=False),
            patch.object(_appium, "frida_gadget_bundle_id", return_value=None),
            patch.object(_appium, "frida_port_state", return_value="unresponsive"),
            pytest.raises(RuntimeError, match=r"192\.0\.2\.50:27042 timed out after terminating .*another suspended app"),
        ):
            _appium.appium_restart_app("http://host.docker.internal:4723", device, "value_passing.frooky.target.app", retries=1)

    def test_reports_errors_of_the_appium_client_as_runtime_errors(self):
        device = _device.Device(id="emulator-5554", platform="android", kind="emulator", frida_mode="server")

        with patch("appium.webdriver.Remote", side_effect=WebDriverException("no space left")), pytest.raises(RuntimeError, match="session for emulator-5554: no space left"):
            _appium.appium_restart_app("http://127.0.0.1:4723", device, "a.b")

        driver = MagicMock()
        driver.activate_app.side_effect = WebDriverException("not installed")
        with patch("appium.webdriver.Remote", return_value=driver), pytest.raises(RuntimeError, match=r"could not activate a\.b on emulator-5554: not installed"):
            _appium.appium_restart_app("http://127.0.0.1:4723", device, "a.b")
        assert driver.activate_app.call_count == 2

        driver.activate_app.side_effect = HTTPError("timed out")
        with patch("appium.webdriver.Remote", return_value=driver), pytest.raises(RuntimeError, match=r"stopped answering .* timed out"):
            _appium.appium_restart_app("http://127.0.0.1:4723", device, "a.b")
        assert driver.quit.call_count == 2

    def test_clamps_wda_platform_version_to_host_sdk_and_diagnoses_missing_driver_or_team_id(self):
        newer_phone = _device.Device(
            id="ios-phone",
            platform="ios",
            kind="device",
            frida_mode="gadget",
            frida_host="127.0.0.1:27043",
            os_version="27.3",
            sdk_version="27.2",
            appium_udid="00008140-00045506363A801C",
            team_id="D63BQ5LV59",
        )
        assert _appium.ios_wda_platform_version(newer_phone) == "27.2"
        env = _device_tests._integration_env(newer_phone, "http://host.docker.internal:4723")
        assert env["IOS_WDA_PLATFORM_VERSION"] == "27.2"

        older_phone = _device.Device(
            id="ios-phone-old",
            platform="ios",
            kind="device",
            frida_mode="gadget",
            os_version="27.1",
            sdk_version="27.2",
        )
        assert _appium.ios_wda_platform_version(older_phone) is None

        with (
            patch.object(_appium, "appium_reachable", return_value=True),
            patch.object(_appium, "installed_appium_drivers", return_value=["uiautomator2"]),
            pytest.raises(RuntimeError, match='appium driver install "xcuitest@\\^13"'),
        ):
            _appium.verify_appium_ready("http://127.0.0.1:4723", ["ios"])

        err_driver = _appium._format_appium_session_error(
            newer_phone,
            "Could not find a driver for automationName 'XCUITest' and platformName 'iOS'",
        )
        assert 'appium driver install "xcuitest@^13"' in err_driver

        no_team_phone = _device.Device(id="ios-phone", platform="ios", kind="device", frida_mode="gadget")
        assert "Xcode -> Settings -> Accounts" in _appium._format_appium_session_error(no_team_phone, "xcodebuild failed")

    def test_prepare_takes_none_of_several_devices_by_itself(self, monkeypatch):
        phones = [_device.Device(id=name, platform="android", kind="device", frida_mode="usb") for name in ("phone-1", "phone-2")]
        monkeypatch.delenv("ANDROID_SERIAL", raising=False)
        monkeypatch.setattr(_device_selection, "load_device_config", list)
        monkeypatch.setattr(_device_selection, "discover_devices", lambda **_: phones)

        with pytest.raises(SystemExit, match="pass -d <id>"):
            devices_cli.cmd_prepare(devices_cli.build_parser().parse_args(["prepare"]))

        args = devices_cli.build_parser().parse_args(["prepare", "-a"])
        assert _device_selection.select_devices(args, default_all=False, probe_remote=False) == phones

    def test_prepare_provisions_ios_gadget_targets_via_appium(self):
        phone = _device.Device(
            id="00008140-00045506363A801C",
            platform="ios",
            kind="device",
            frida_mode="gadget",
            frida_host="127.0.0.1:27043",
            appium_udid="00008140-00045506363A801C",
            team_id="D63BQ5LV59",
        )
        args = devices_cli.build_parser().parse_args(["prepare", "-d", "ios-device"])
        with (
            patch.object(devices_cli, "select_devices", return_value=[phone]),
            patch.object(_device_selection, "verify_appium_ready") as verify_mock,
            patch.object(devices_cli, "appium_restart_app") as restart_mock,
        ):
            assert devices_cli.cmd_prepare(args) == 0

        verify_mock.assert_called_once()
        restart_mock.assert_called_once_with("http://host.docker.internal:4723" if "APPIUM_URL" in _appium.os.environ else _appium.APPIUM_DEFAULT_URL, phone, "value_passing.frooky.target.app")


class TestAppiumServer:
    def test_address_without_an_appium_server_is_not_reachable(self):
        assert _appium.appium_reachable("") is False
        with patch("urllib.request.urlopen", side_effect=http.client.BadStatusLine("SSH-2.0")):
            assert _appium.appium_reachable("http://192.0.2.10:22") is False

    def test_empty_appium_url_means_the_default(self, monkeypatch):
        monkeypatch.setenv("APPIUM_URL", "")
        assert runpy.run_path(_appium.__file__)["APPIUM_DEFAULT_URL"] == "http://127.0.0.1:4723"

    def test_drivers_of_a_computer_count_only_for_its_own_server(self, monkeypatch):
        monkeypatch.setenv("IOS_DISCOVERY_URL", "http://192.0.2.20:4724")
        with (
            patch.object(_appium, "detect_installed_appium_drivers", return_value=["uiautomator2"]),
            patch("urllib.request.urlopen", return_value=http_response(b'{"ok": true, "appium_drivers": ["xcuitest"]}')),
        ):
            assert _appium.installed_appium_drivers("localhost:4723") == ["uiautomator2"]
            assert _appium.installed_appium_drivers("192.0.2.20:4723") == ["xcuitest"]
            assert _appium.installed_appium_drivers("192.0.2.10:4723") is None


class TestAndroidDiscovery:
    def test_lists_a_device_without_usb_permissions(self):
        state = "no permissions (user in plugdev group; are your udev rules wrong?); see [http://developer.android.com/tools/device.html]"
        output = f"List of devices attached\nemulator-5554\tdevice\nR5CT10\t{state}\n\n"

        with patch("subprocess.run", return_value=MagicMock(stdout=output)):
            assert _devices.adb_devices() == [("emulator-5554", "device"), ("R5CT10", state)]

    def test_device_with_a_failing_shell_is_not_ready(self):
        with patch.object(_devices, "adb_devices", return_value=[("R5CT10", "device")]), patch("subprocess.run", return_value=MagicMock(returncode=1, stdout="")):
            [phone] = _devices.discover_android_devices()

        assert phone.state == "adb shell failed"


class TestInstallAndDeleteDevices:
    def test_parser_exposes_expected_commands(self):
        parser = devices_cli.build_parser()
        assert parser.parse_args(["delete", "value-passing-java"]).command == "delete"
        assert parser.parse_args(["uninstall", "value-passing-java"]).command == "uninstall"

    def test_installs_built_ios_simulator_bundle_and_errors_when_missing(self, tmp_path):
        sim = _device.Device(
            id="ios-simulator",
            platform="ios",
            kind="simulator",
            frida_mode="gadget",
            appium_udid="SIM-UDID-1234",
        )
        with patch.object(_device_apps, "IOS_TARGET_APPS_DIR", tmp_path):
            with pytest.raises(SystemExit, match=r"target_apps\.py build -p ios --gadget"):
                _device_apps._install_ios_devices([sim], ["value-passing"])

            (tmp_path / "dist" / "value-passing.app").mkdir(parents=True)
            make_calls: list[tuple[str, str, list[str]]] = []

            def fake_make_ios(target, app, make_vars, capture=False):
                make_calls.append((target, app, list(make_vars)))
                return MagicMock(returncode=0, stdout="", stderr="")

            with patch.object(_device_apps, "_make_ios", side_effect=fake_make_ios):
                results = _device_apps._install_ios_devices([sim], ["value-passing"])

        assert results == {"ios-simulator": True}
        assert make_calls == [("install", "value-passing", ["PLATFORM=simulator", "SIM_UDID=SIM-UDID-1234"])]

    def test_android_install_skips_matching_hash_and_delete_is_idempotent(self, tmp_path):
        device = _device.android_device("emulator-5554", "emulator-5554")
        apk = tmp_path / "value-passing-java.apk"
        apk.write_bytes(b"apk-bytes")

        with (
            patch.object(_device_apps, "_android_installed_hash", return_value="matching-hash"),
            patch("subprocess.run") as run_mock,
        ):
            assert _device_apps._install_android_app(device, "value-passing-java", apk, "matching-hash") is True
            run_mock.assert_not_called()

        with (
            patch.object(_device_apps, "_android_installed_apk_path", side_effect=[None, "/data/app/base.apk"]),
            patch("subprocess.run", return_value=MagicMock(returncode=0, stdout="Success", stderr="")) as run_mock,
        ):
            assert _device_apps._delete_android_app(device, "value-passing-java") is True
            run_mock.assert_not_called()
            assert _device_apps._delete_android_app(device, "value-passing-java") is True
            run_mock.assert_called_once()

    def test_names_a_device_that_is_not_ready_and_goes_on_with_the_others(self, capsys):
        emulator, phone = (_device.android_device(serial, serial) for serial in ("emulator-5554", "R5CT10"))
        emulator.state, phone.state = "ready", "unauthorized"

        with patch.object(_device_apps, "select_devices", return_value=[emulator, phone]), patch.object(_device_apps, "_delete_android_apps", return_value=True) as delete:
            assert _device_apps.cmd_delete(parse_args("delete")) == 1

        assert [call.args[0] for call in delete.call_args_list] == [emulator]
        output = capsys.readouterr()
        assert "FAIL  R5CT10: not reachable: unauthorized" in output.err
        assert "clean   emulator-5554" in output.out and "FAILED  R5CT10" in output.out

    def test_delete_reports_a_timeout_of_adb(self, capsys):
        device = _device.android_device("emulator-5554", "emulator-5554")

        with patch("subprocess.run", side_effect=subprocess.TimeoutExpired("adb", 30)):
            assert _device_apps._delete_android_apps(device, ["value-passing-java"]) is False
        assert "FAIL  emulator-5554: adb timed out after 30 s" in capsys.readouterr().out

    @pytest.mark.parametrize("run", [_device_apps._install_ios_devices, _device_apps._delete_ios_devices])
    @pytest.mark.parametrize("stuck", ["PHONE", "SIM"])
    def test_timeout_of_an_ios_device_does_not_stop_the_others(self, tmp_path, capsys, run, stuck):
        devices = [_device.Device(id=udid, platform="ios", kind=kind, frida_mode="gadget", appium_udid=udid) for udid, kind in (("PHONE", "device"), ("SIM", "simulator"))]
        for folder in ("dist", "dist/device"):
            (tmp_path / folder / "value-passing.app").mkdir(parents=True)

        def fake_run(cmd, timeout, **_kwargs):
            if any(stuck in arg for arg in cmd):
                raise subprocess.TimeoutExpired(cmd, timeout)
            return MagicMock(returncode=0, stdout="", stderr="")

        with patch.object(_device_apps, "IOS_TARGET_APPS_DIR", tmp_path), patch("subprocess.run", side_effect=fake_run):
            assert run(devices, ["value-passing"]) == {"PHONE": stuck != "PHONE", "SIM": stuck != "SIM"}
        assert f"FAIL  {stuck}: timed out after" in capsys.readouterr().out

    def test_install_goes_on_after_an_app_that_failed(self):
        device = _device.android_device("emulator-5554", "emulator-5554")
        apks = {app: (Path(f"{app}.apk"), "hash") for app in ("value-passing-java", "value-passing-native")}

        with patch.object(_device_apps, "_install_android_app", side_effect=[False, True]) as install:
            assert _device_apps._install_android_apps(device, apks, force=False) is False
        assert install.call_count == 2


class TestAgentTestCommand:
    def test_keeps_default_suite_paths_when_only_option_flags_are_passed(self):
        android = _device.Device(id="emulator-5554", platform="android", kind="emulator", frida_mode="server")
        ios_local = _device.Device(id="SIM-UDID", platform="ios", kind="simulator", frida_mode="local", bundle_id="value_passing.frooky.target.app")
        ios_gadget = _device.Device(id="ios-sim", platform="ios", kind="simulator", frida_mode="gadget", frida_host="127.0.0.1:27042")

        with patch.object(_device_tests, "android_installed_apps", return_value={_device.DEFAULT_ANDROID_PACKAGE_ID}):
            cmd_a, env_a, _ = _device_tests._agent_test_command(android, "http://127.0.0.1:4723", extra_args=["-o", "test-results-agent-android.json"])
        cmd_l, _, _ = _device_tests._agent_test_command(ios_local, "http://127.0.0.1:4723", extra_args=["-o", "test-results-agent-ios.json"])
        with patch.object(_device_tests, "frida_gadget_bundle_id", return_value="value_passing.frooky.target.app"):
            cmd_g, _, _ = _device_tests._agent_test_command(ios_gadget, "http://127.0.0.1:4723", extra_args=["-o", "report.json"], restart_gadget=False)

        assert cmd_a == ["npm", "run", "test:android", "--", "-D", "emulator-5554", "-o", "test-results-agent-android.json"]
        assert "FRIDA_TEST_APP" not in env_a
        assert cmd_l == ["npm", "run", "test:ios:simulator", "--", "-o", "test-results-agent-ios.json"]
        assert cmd_g == ["npx", "frida-test", "-H", "127.0.0.1:27042", "-n", "Gadget", "-o", "report.json", *_device_tests.IOS_AGENT_TEST_PATHS]

    def test_local_simulator_run_uses_the_selected_simulator(self):
        simulator = _device.Device(id="SIM-UDID-2", platform="ios", kind="simulator", frida_mode="local", appium_udid="SIM-UDID-2")
        with patch.dict("os.environ", {"DEVICE_UDID": "SIM-UDID-1"}):
            _, env, _ = _device_tests._agent_test_command(simulator, "")
        assert env["DEVICE_UDID"] == "SIM-UDID-2"
        npm_scripts = json.loads((_device.AGENT_DIR / "package.json").read_text(encoding="utf-8"))["scripts"]
        assert "simctl launch --terminate-running-process ${DEVICE_UDID:-booted} " in npm_scripts["frida-test:ios:simulator"]

    def test_android_errors_with_install_hint_when_target_app_is_missing(self):
        android = _device.Device(id="emulator-5554", platform="android", kind="emulator", frida_mode="server")

        with (
            patch.object(_device_tests, "android_installed_apps", return_value={"com.android.settings"}),
            pytest.raises(RuntimeError, match=r"value_passing_java\.frooky\.target\.app is not installed on emulator-5554"),
        ):
            _device_tests._agent_test_command(android, "http://127.0.0.1:4723")

    def test_runs_in_the_debuggable_app_if_it_is_installed(self):
        android = _device.Device(id="emulator-5554", platform="android", kind="emulator", frida_mode="server")

        with patch.object(_device_tests, "android_installed_apps", return_value={_device.DEBUGGABLE_ANDROID_PACKAGE_ID}):
            _, env, _ = _device_tests._agent_test_command(android, "", debuggable=True)
        assert env["FRIDA_TEST_APP"] == "value_passing_debuggable.frooky.target.app"

        with (
            patch.object(_device_tests, "android_installed_apps", return_value={_device.DEFAULT_ANDROID_PACKAGE_ID}),
            pytest.raises(RuntimeError, match="install value-passing-debuggable -d emulator-5554"),
        ):
            _device_tests._agent_test_command(android, "", debuggable=True)

    def test_runs_the_debuggable_app_only_on_android_devices_with_frida_server(self):
        android = _device.Device(id="emulator-5554", platform="android", kind="emulator", frida_mode="server")
        gadget = _device.Device(id="phone", platform="android", kind="device", frida_mode="gadget", frida_host="127.0.0.1:27042")
        iphone = _device.Device(id="iphone", platform="ios", kind="device", frida_mode="gadget", frida_host="127.0.0.2:27042")
        args = argparse.Namespace(adb_host=None, debuggable=True, jobs=0, no_restart=False, full=False, pattern=None)

        with (
            patch.object(_device_tests, "apply_adb_host"),
            patch.object(_device_tests, "select_devices", return_value=[android, gadget, iphone]),
            patch.object(_device_tests, "_run_across_devices", return_value=0) as run,
        ):
            assert _device_tests.cmd_test_agent(args, []) == 0
            assert run.call_args.args[0] == [android]

        with patch.object(_device_tests, "apply_adb_host"), patch.object(_device_tests, "select_devices", return_value=[iphone]), pytest.raises(SystemExit, match="needs an Android device"):
            _device_tests.cmd_test_agent(args, [])

    def test_switches_to_explicit_paths_when_positional_test_paths_are_passed(self):
        android = _device.Device(id="emulator-5554", platform="android", kind="emulator", frida_mode="server")

        with patch.object(_device_tests, "android_installed_apps", return_value={_device.DEFAULT_ANDROID_PACKAGE_ID}):
            cmd, _, _ = _device_tests._agent_test_command(android, "http://127.0.0.1:4723", extra_args=["-o", "report.json", "./src/shared"])

        assert cmd == ["npm", "run", "frida-test:android", "--", "-D", "emulator-5554", "-o", "report.json", "./src/shared"]

    def test_android_gadget_target_uses_remote_frida_host_and_android_test_paths(self):
        android_gadget = _device.Device(
            id="android-gadget",
            platform="android",
            kind="device",
            frida_mode="gadget",
            frida_host="127.0.0.1:27042",
        )
        cmd, _, _ = _device_tests._agent_test_command(android_gadget, "http://127.0.0.1:4723", restart_gadget=False)
        assert cmd == [
            "npx",
            "frida-test",
            "-H",
            "127.0.0.1:27042",
            "-n",
            "Gadget",
            "./src/android",
            "./src/shared",
            "./src/FrookyAgent.test.ts",
        ]

    def test_deduplicates_shared_suites_across_multiple_devices_and_runs_in_parallel(self):
        emu1 = _device.Device(id="emulator-5554", platform="android", kind="emulator", frida_mode="server")
        emu2 = _device.Device(id="emulator-5556", platform="android", kind="emulator", frida_mode="server")
        ios_gadget = _device.Device(id="ios-sim", platform="ios", kind="simulator", frida_mode="gadget", frida_host="127.0.0.1:27042")

        cmds: list[list[str]] = []
        lock = threading.Lock()

        def fake_run(cmd, **_kwargs):
            with lock:
                cmds.append(list(cmd))
            return MagicMock(returncode=0, stdout="ok\n")

        args = argparse.Namespace(
            adb_host=None,
            appium=None,
            devices=None,
            platform=None,
            all=True,
            frida_host=None,
            pattern=None,
            no_restart=True,
            full=False,
            jobs=0,
        )
        with (
            patch.object(_device_tests, "select_devices", return_value=[emu1, emu2, ios_gadget]),
            patch.object(_device_tests, "android_installed_apps", return_value={_device.DEFAULT_ANDROID_PACKAGE_ID}),
            patch.object(_device_tests, "frida_gadget_bundle_id", return_value="value_passing.frooky.target.app"),
            patch("subprocess.run", side_effect=fake_run),
        ):
            assert _device_tests.cmd_test_agent(args, []) == 0

        by_first_flag = {" ".join(cmd[:5]): cmd for cmd in cmds}
        assert ["npm", "run", "test:android", "--", "-D", "emulator-5554"] in cmds
        assert ["npm", "run", "frida-test:android", "--", "-D", "emulator-5556", "./src/android", "./src/shared/gum", "./src/shared/native", "./src/FrookyAgent.test.ts"] in cmds
        assert by_first_flag["npx frida-test -H 127.0.0.1:27042 -n"] == [
            "npx",
            "frida-test",
            "-H",
            "127.0.0.1:27042",
            "-n",
            "Gadget",
            "./src/ios",
            "./src/shared/gum",
            "./src/shared/native",
            "./src/FrookyAgent.test.ts",
        ]

    def test_parallel_integration_assigns_distinct_appium_system_ports_and_serializes_adb_by_default(self):
        emu1 = _device.Device(id="emulator-5554", platform="android", kind="emulator", frida_mode="server")
        emu2 = _device.Device(id="emulator-5556", platform="android", kind="emulator", frida_mode="server")
        ios_sim = _device.Device(id="ios-sim", platform="ios", kind="simulator", frida_mode="gadget", frida_host="127.0.0.1:27042")
        seen_envs: dict[str, str | None] = {}
        active_android = 0
        max_active_android = 0
        lock = threading.Lock()

        def fake_run(_cmd, *, env, **_kwargs):
            nonlocal active_android, max_active_android
            serial = env.get("ANDROID_SERIAL")
            if serial:
                with lock:
                    seen_envs[serial] = env.get("APPIUM_SYSTEM_PORT")
                    active_android += 1
                    max_active_android = max(max_active_android, active_android)
                try:
                    threading.Event().wait(0.02)
                finally:
                    with lock:
                        active_android -= 1
            return MagicMock(returncode=0, stdout="passed\n")

        args = argparse.Namespace(adb_host=None, appium=None, devices=None, platform=None, all=True, frida_host=None, jobs=0)
        with (
            patch.object(_device_selection, "verify_appium_ready"),
            patch.object(_device_tests, "select_devices", return_value=[emu1, emu2, ios_sim]),
            patch("subprocess.run", side_effect=fake_run),
        ):
            assert _device_tests.cmd_test_integration(args, []) == 0

        assert seen_envs == {"emulator-5554": "8210", "emulator-5556": "8211"}
        assert max_active_android == 1

    @pytest.mark.parametrize(
        ("command", "run", "extra"),
        [
            ("test-agent", "cmd_test_agent", ["-o", "report.json"]),
            ("test-integration", "cmd_test_integration", ["--report-log=report.jsonl"]),
            ("test-integration", "cmd_test_integration", ["--junitxml", "report.xml"]),
        ],
    )
    def test_report_file_needs_a_single_device(self, command, run, extra):
        emulators = [_device.android_device(serial, serial) for serial in ("emulator-5554", "emulator-5556")]
        with (
            patch.object(_device_tests, "select_devices", side_effect=[emulators[:1], emulators]),
            patch.object(_device_tests, "android_installed_apps", return_value=set()),
            patch.object(_device_selection, "verify_appium_ready"),
            patch("subprocess.run", return_value=MagicMock(returncode=0, stdout="passed\n")) as subprocess_run,
        ):
            assert getattr(devices_cli, run)(parse_args(command), extra) == 0
            with pytest.raises(SystemExit, match="needs a single device"):
                getattr(devices_cli, run)(parse_args(command, "-a"), extra)
        subprocess_run.assert_called_once()

    @pytest.mark.parametrize(
        ("pytest_args", "has_path"),
        [(["-k", "docs"], False), (["--report-log", "report.jsonl"], False), (["--deselect", "docs/test_a.py::test_b"], False), (["docs"], True), (["-k", "docs", "docs/test_a.py::test_b"], True)],
    )
    def test_only_a_test_path_replaces_the_folder_of_the_platform(self, tmp_path, monkeypatch, pytest_args, has_path):
        (tmp_path / "docs").mkdir()
        for file in ("docs/test_a.py", "report.jsonl"):
            (tmp_path / file).touch()
        monkeypatch.chdir(tmp_path)
        with patch("subprocess.run", return_value=MagicMock(returncode=0)) as run:
            _device_tests._run_pytest_for_device(_device.android_device("emulator-5554", "emulator-5554"), "http://127.0.0.1:4723", pytest_args)
        folder = [] if has_path else [str(_device_tests.INTEGRATION_TESTS_DIR / "android")]
        assert run.call_args.args[0][4:] == [*folder, *pytest_args]


class TestSocketAndFridaProbes:
    def test_proxy_immediate_eof_is_treated_as_closed_port(self):
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.bind(("127.0.0.1", 0))
        srv.listen(5)
        addr = f"127.0.0.1:{srv.getsockname()[1]}"

        def close_immediately():
            while True:
                try:
                    conn, _ = srv.accept()
                except OSError:
                    break
                conn.close()

        threading.Thread(target=close_immediately, daemon=True).start()
        try:
            assert _frida_gadget.tcp_reachable(addr, timeout=0.5) is False
            assert _frida_gadget._probe_frida_websocket(addr, timeout=0.5) == "closed"
            dev = _device.Device(id="ios-sim", platform="ios", kind="simulator", frida_mode="gadget", frida_host=addr)
            assert _frida_gadget.probe_remote_frida(dev).state == "offline (port closed)"
        finally:
            srv.close()

    def test_silent_open_socket_reports_unresponsive_without_stalling(self):
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.bind(("127.0.0.1", 0))
        srv.listen(5)
        addr = f"127.0.0.1:{srv.getsockname()[1]}"
        held: list[socket.socket] = []

        def accept_and_hold():
            while True:
                try:
                    conn, _ = srv.accept()
                except OSError:
                    break
                held.append(conn)

        threading.Thread(target=accept_and_hold, daemon=True).start()
        try:
            assert _frida_gadget.tcp_reachable(addr, timeout=0.3) is True
            assert _frida_gadget._probe_frida_websocket(addr, timeout=0.2) == "unresponsive"
            dev = _device.Device(id="ios-sim", platform="ios", kind="simulator", frida_mode="gadget", frida_host=addr)
            with patch.object(_frida_gadget, "_probe_frida_websocket", return_value="unresponsive"):
                assert _frida_gadget.probe_remote_frida(dev).state == "unresponsive (timeout)"
        finally:
            for conn in held:
                conn.close()
            srv.close()

    def test_connect_timeout_reports_unresponsive_and_not_closed(self):
        with patch.object(_frida_gadget.socket, "create_connection", side_effect=TimeoutError("timed out")):
            assert _frida_gadget._probe_frida_websocket("192.0.2.10:27042", timeout=0.1) == "unresponsive"
            assert _frida_gadget.wait_for_tcp_closed("192.0.2.10:27042", timeout=0.05) is False
            dev = _device.Device(id="iphone", platform="ios", kind="device", frida_mode="gadget", frida_host="192.0.2.10:27042")
            assert _frida_gadget.probe_remote_frida(dev).state == "unresponsive (timeout)"


class TestIosHostDiscovery:
    def test_parses_simctl_and_devicectl_skipping_disconnected_pairings(self):
        simctl = {
            "devices": {
                "com.apple.CoreSimulator.SimRuntime.iOS-18-3-1": [
                    {"udid": "SIM-1", "name": "iPhone 16", "state": "Booted"},
                    {"udid": "SIM-2", "name": "iPhone 15", "state": "Shutdown"},
                ],
                "com.apple.CoreSimulator.SimRuntime.watchOS-11-0": [
                    {"udid": "WATCH-1", "name": "Apple Watch", "state": "Booted"},
                ],
            }
        }
        devicectl = {
            "result": {
                "devices": [
                    {
                        "hardwareProperties": {
                            "platform": "iOS",
                            "udid": "DEV-CONNECTED",
                            "marketingName": "iPhone 15 Pro",
                            "cpuType": {"name": "arm64e"},
                        },
                        "deviceProperties": {"name": "Test Phone", "osVersionNumber": "18.2"},
                        "connectionProperties": {"pairingState": "paired", "transportType": "wired", "tunnelState": "available"},
                    },
                    {
                        "hardwareProperties": {"platform": "iOS", "udid": "DEV-REMEMBERED", "marketingName": "Old iPhone"},
                        "deviceProperties": {"osVersionNumber": "17.5"},
                        "connectionProperties": {"pairingState": "paired", "tunnelState": "unavailable"},
                    },
                ]
            }
        }

        sims = _ios_host_discovery.parse_simctl_devices(simctl, host_arch="aarch64")
        devs = _ios_host_discovery.parse_devicectl_devices(devicectl)

        assert sims == [
            {
                "id": "SIM-1",
                "kind": "simulator",
                "name": "iPhone 16",
                "os_version": "18.3.1",
                "arch": "arm64",
                "state": "booted",
                "udid": "SIM-1",
            }
        ]
        assert devs == [
            {
                "id": "DEV-CONNECTED",
                "kind": "device",
                "name": "iPhone 15 Pro",
                "os_version": "18.2",
                "arch": "arm64e",
                "state": "connected",
                "udid": "DEV-CONNECTED",
            }
        ]

    @pytest.mark.parametrize(("host", "status"), [("127.0.0.1:4724", 200), ("[::1]:4724", 200), ("localhost:4724", 200), ("host.docker.internal:4724", 200), ("mac.local", 200), ("attacker.example:4724", 403), ("127.0.0.1.attacker.example", 403)])
    def test_the_discovery_server_answers_no_web_page(self, host, status):
        with (
            patch.object(_ios_host_discovery, "collect_local_ios_devices", return_value=[]),
            _ios_host_discovery._DiscoveryServer(("127.0.0.1", 0), _ios_host_discovery._DiscoveryHandler) as server,
        ):
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                connection = http.client.HTTPConnection("127.0.0.1", server.server_address[1], timeout=5)
                connection.request("GET", "/devices", headers={"Host": host})
                assert connection.getresponse().status == status
                connection.close()
            finally:
                server.shutdown()

    def test_http_discovery_server_exposes_usb_gadget_relay_and_team_id(self):
        fake_items = [
            {
                "id": "SIM-UDID-1",
                "kind": "simulator",
                "name": "iPhone 16 Pro",
                "os_version": "18.4",
                "arch": "arm64",
                "state": "booted",
                "udid": "SIM-UDID-1",
            },
            {
                "id": "USB-PHONE-UDID",
                "kind": "device",
                "name": "iPhone 16",
                "os_version": "18.4",
                "arch": "arm64e",
                "state": "connected",
                "udid": "USB-PHONE-UDID",
                "usb": True,
                "gadget_relay_port": 27043,
                "team_id": "AB12CD34EF",
            },
            {
                "id": "WIFI-PHONE-UDID",
                "kind": "device",
                "name": "iPhone 15",
                "os_version": "18.2",
                "arch": "arm64e",
                "state": "connected",
                "udid": "WIFI-PHONE-UDID",
                "team_id": "AB12CD34EF",
            },
        ]

        with (
            patch.object(_ios_host_discovery, "collect_local_ios_devices", return_value=fake_items),
            _ios_host_discovery._DiscoveryServer(("127.0.0.1", 0), _ios_host_discovery._DiscoveryHandler) as server,
        ):
            port = server.server_address[1]
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                url = f"http://127.0.0.1:{port}"
                with (
                    patch.dict("os.environ", {"IOS_DISCOVERY_URL": url}, clear=False),
                    patch.object(_devices.shutil, "which", return_value=None),
                    patch.object(_frida_gadget, "_probe_frida_websocket", return_value="closed"),
                ):
                    discovered = _devices.discover_devices(platform="ios")
            finally:
                server.shutdown()

        assert [(d.id, d.kind, d.frida_mode, d.frida_host, d.team_id, d.state) for d in discovered] == [
            ("SIM-UDID-1", "simulator", "gadget", "127.0.0.1:27042", None, "booted (gadget offline)"),
            ("USB-PHONE-UDID", "device", "gadget", "127.0.0.1:27043", "AB12CD34EF", "connected (gadget offline)"),
            ("WIFI-PHONE-UDID", "device", "gadget", None, "AB12CD34EF", "connected (plug in via USB or pass --frida-host)"),
        ]
        usb_env = _device_tests._integration_env(discovered[1], "http://host.docker.internal:4723")
        assert usb_env["DEVICE_UDID"] == "USB-PHONE-UDID"
        assert usb_env["IOS_TEAM_ID"] == "AB12CD34EF"
        assert usb_env["IOS_FRIDA_HOST"] == "127.0.0.1:27043"
        assert usb_env["IOS_FRIDA_TARGET"] == "Gadget"
        assert "IOS_WDA_URL" not in usb_env

    @pytest.mark.parametrize(
        ("first_answer", "devices_answer", "found", "waited", "warning"),
        [
            (0, 10, ["PHONE"], 10, ""),
            (0, 60, [], 30, "Warning: the iOS devices are missing, as the discovery server at http://192.0.2.20:4724 needs more than 30 s\n"),
            (60, 60, [], 2, ""),
        ],
        ids=["slow", "too slow", "silent"],
    )
    def test_waits_for_a_discovery_server_that_answers_at_all(self, capsys, first_answer, devices_answer, found, waited, warning):
        waits = []

        def urlopen(url, timeout):
            needed = devices_answer if url.endswith("/devices") else first_answer
            waits.append(min(needed, timeout))
            if needed > timeout:
                raise TimeoutError("timed out")
            if not url.endswith("/devices"):
                raise urllib.error.HTTPError(url, 404, "Not Found", Message(), None)
            return http_response(b'{"devices": [{"udid": "PHONE", "kind": "device"}]}')

        with (
            patch.dict("os.environ", {"IOS_DISCOVERY_URL": "http://192.0.2.20:4724"}),
            patch.object(_devices.shutil, "which", return_value=None),
            patch("urllib.request.urlopen", side_effect=urlopen),
        ):
            assert [d.id for d in _devices.discover_ios_targets(probe_remote=False)] == found
        assert sum(waits) == waited
        assert capsys.readouterr().err == warning

    @pytest.mark.skipif(not hasattr(socket, "AF_UNIX"), reason="AF_UNIX not supported")
    def test_usbmux_relay_forwards_websocket_and_closes_when_gadget_offline(self):
        # Keep AF_UNIX path short (<104 chars on macOS, where $TMPDIR can be long).
        with tempfile.TemporaryDirectory(prefix="ux-", dir="/tmp") as sock_dir:
            sock_path = f"{sock_dir}/usbmuxd"
            state = {"gadget_online": True, "seen_connect_ports": []}
            mux_srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            mux_srv.bind(sock_path)
            mux_srv.listen(8)

            def handle_mux_conn(conn: socket.socket) -> None:
                with conn:
                    req = _ios_host_discovery._usbmux_recv_plist(conn)
                    msg_type = req.get("MessageType")
                    if msg_type == "ListDevices":
                        _ios_host_discovery._usbmux_send_plist(
                            conn,
                            {
                                "DeviceList": [
                                    {
                                        "DeviceID": 7,
                                        "Properties": {
                                            "ConnectionType": "USB",
                                            "SerialNumber": "000081100011223344556677",
                                        },
                                    },
                                    {
                                        "DeviceID": 8,
                                        "Properties": {
                                            "ConnectionType": "Network",
                                            "SerialNumber": "WIFI-ONLY-SERIAL",
                                        },
                                    },
                                ]
                            },
                        )
                    elif msg_type == "Connect":
                        state["seen_connect_ports"].append(req.get("PortNumber"))
                        if not state["gadget_online"]:
                            _ios_host_discovery._usbmux_send_plist(conn, {"MessageType": "Result", "Number": 3})
                            return
                        _ios_host_discovery._usbmux_send_plist(conn, {"MessageType": "Result", "Number": 0})
                        http_req = conn.recv(1024)
                        if b"Upgrade: websocket" in http_req:
                            conn.sendall(b"HTTP/1.1 101 Switching Protocols\r\n\r\n")

            def accept_mux() -> None:
                while True:
                    try:
                        conn, _ = mux_srv.accept()
                    except OSError:
                        break
                    threading.Thread(target=handle_mux_conn, args=(conn,), daemon=True).start()

            threading.Thread(target=accept_mux, daemon=True).start()
            manager = _ios_host_discovery.UsbmuxRelayManager(bind_host="127.0.0.1", base_port=0, socket_path=sock_path)
            try:
                usb_map = _ios_host_discovery.list_usbmux_usb_devices(socket_path=sock_path)
                assert usb_map == {"000081100011223344556677": 7}

                # Hyphenated devicectl ECID UDID matches unhyphenated usbmuxd SerialNumber.
                udid = "00008110-0011223344556677"
                ports = manager.sync_devices([udid])
                addr = f"127.0.0.1:{ports[udid]}"

                assert _frida_gadget._probe_frida_websocket(addr, timeout=2.0) == "open"
                assert state["seen_connect_ports"] == [socket.htons(27042)]

                state["gadget_online"] = False
                assert _frida_gadget._probe_frida_websocket(addr, timeout=2.0) == "closed"
                assert _frida_gadget.wait_for_tcp_closed(addr, timeout=2.0) is True

                assert manager.sync_devices([]) == {}
            finally:
                manager.close()
                mux_srv.close()

    def test_local_ios_discovery_warns_on_xcrun_timeout_and_keeps_other_results(self, capsys):
        sim_json = json.dumps(
            {
                "devices": {
                    "com.apple.CoreSimulator.SimRuntime.iOS-26-5": [
                        {"udid": "SIM-26-5", "name": "iPhone 17 Pro", "state": "Booted"},
                    ]
                }
            }
        )

        def fake_run(cmd, **_kwargs):
            if "devicectl" in cmd:
                raise subprocess.TimeoutExpired(cmd, _ios_host_discovery.XCRUN_TIMEOUT)
            return subprocess.CompletedProcess(cmd, 0, stdout=sim_json, stderr="")

        with patch.object(_ios_host_discovery.subprocess, "run", side_effect=fake_run):
            devices = _ios_host_discovery.collect_local_ios_devices("/usr/bin/xcrun")

        assert [d["udid"] for d in devices] == ["SIM-26-5"]
        assert "Warning: Command '['/usr/bin/xcrun', 'devicectl'" in capsys.readouterr().err


CONFIG = """
iphone: { gadget: 192.0.2.10 }
ios-simulator: { gadget: "192.0.2.20:27050", simulator: true }
android-api36: { adb: 192.0.2.20, serial: emulator-5554 }
android-api35: { adb: "192.0.2.20:5038", serial: R5CT10 }
"""


class TestDeviceConfig:
    def test_loads_entries_with_default_and_given_ports(self, device_config):
        device_config.write_text(CONFIG)
        iphone, simulator, api36, api35 = _device_config.load_device_config()

        assert (iphone.id, iphone.platform, iphone.kind, iphone.frida_mode, iphone.frida_host) == ("iphone", "ios", "device", "gadget", "192.0.2.10:27042")
        assert (simulator.kind, simulator.frida_host) == ("simulator", "192.0.2.20:27050")
        assert (api36.id, api36.platform, api36.kind, api36.frida_mode, api36.serial, api36.adb_server) == ("android-api36", "android", "emulator", "server", "emulator-5554", "192.0.2.20:5037")
        assert (api35.kind, api35.serial, api35.adb_server) == ("device", "R5CT10", "192.0.2.20:5038")

    def test_example_file_is_valid(self):
        assert [d.id for d in _device_config.load_device_config(SCRIPTS.parent / "frooky-devices.yaml.example")] == ["iphone", "ios-simulator", "android-api36", "android-api35"]

    @pytest.mark.parametrize("content", [None, "", "# only a comment"])
    def test_missing_or_empty_file_has_no_entries(self, device_config, content):
        if content is not None:
            device_config.write_text(content)
        assert _device_config.load_device_config() == []

    @pytest.mark.parametrize(
        ("content", "message"),
        [
            ("phone: { gadgt: 192.0.2.10 }", "entry 'phone': unknown key 'gadgt' .allowed: gadget, simulator, adb, serial"),
            ("phone: { gadget: 27042 }", "entry 'phone': 'gadget' must be text"),
            ("phone: { gadget: 192.0.2.10, simulator: 1 }", "entry 'phone': 'simulator' must be true or false"),
            ("phone: { adb: 192.0.2.10, serial: 123456 }", "entry 'phone': 'serial' must be text, put it in quotes"),
            ("phone: { adb: 192.0.2.10 }", "entry 'phone': 'adb' needs the 'serial'"),
            ("phone: { gadget: 192.0.2.10, serial: X }", "entry 'phone': 'serial' only applies to 'adb'"),
            ("phone: { adb: 192.0.2.10, serial: X, simulator: true }", "entry 'phone': 'simulator' only applies to 'gadget'"),
            ("phone: { gadget: 192.0.2.10, adb: 192.0.2.10 }", "entry 'phone': needs either 'gadget' or 'adb'"),
            ("phone: {}", "entry 'phone': needs either 'gadget' or 'adb'"),
            ("phone: { gadget: 'http://192.0.2.10' }", "entry 'phone': 'gadget' must be <host> or <host>:<port>"),
            ("phone: { gadget: '192.0.2.10:99999' }", "entry 'phone': 'gadget' must be <host> or <host>:<port>"),
            ("phone: 192.0.2.10", "entry 'phone': expected"),
            ("15: { gadget: 192.0.2.10 }", "entry '15': the name must be text"),
            ("- phone", "expected entries such as"),
            ("phone: { gadget: ", "not valid YAML"),
        ],
    )
    def test_errors_name_the_entry(self, device_config, content, message):
        device_config.write_text(content)
        with pytest.raises(_device_config.DeviceConfigError, match=f"^frooky-devices.yaml: {message}"):
            _device_config.load_device_config()

    def test_cli_reports_a_broken_file_without_a_traceback(self, device_config):
        device_config.write_text("phone: { gadgt: 192.0.2.10 }")
        with patch.object(sys, "argv", ["devices.py", "list"]), pytest.raises(SystemExit, match="entry 'phone'"):
            devices_cli.main()


class TestConfiguredDeviceSelection:
    LOCAL = _device.android_device("emulator-5554", "emulator-5554")

    @pytest.fixture(autouse=True)
    def config(self, device_config):
        device_config.write_text(CONFIG)
        with (
            patch.object(_device_selection, "probe_configured_devices", side_effect=lambda devices, *_: devices),
            patch.object(_device_selection, "discover_devices", return_value=[self.LOCAL]) as self.discover,
            patch.dict("os.environ", {"ADB_SERVER_SOCKET": "tcp:local:5037"}),
        ):
            yield

    def select(self, *argv: str):
        return _device_selection.select_devices(parse_args("test-agent", *argv), default_all=False)

    def test_name_selects_the_entry_before_shorthands_and_without_discovery(self):
        [simulator] = self.select("-d", "ios-simulator")
        assert simulator.frida_host == "192.0.2.20:27050"
        self.discover.assert_not_called()

    def test_serial_selects_the_local_device(self):
        assert self.select("-d", "emulator-5554") == [self.LOCAL]
        assert [d.id for d in self.select("-d", "android-api36", "-d", "emulator-5554")] == ["android-api36", "emulator-5554"]

    def test_serial_of_an_entry_does_not_stand_in_for_a_missing_local_device(self):
        self.discover.return_value = []
        with pytest.raises(SystemExit, match=r"Unknown device.*emulator-5554 .available: iphone, ios-simulator, android-api36, android-api35"):
            self.select("-d", "android-api36", "-d", "emulator-5554")

    def test_all_covers_local_devices_and_entries_once(self):
        assert [d.id for d in self.select("-a")] == ["emulator-5554", "iphone", "ios-simulator", "android-api36", "android-api35"]
        self.discover.return_value = []
        assert [d.id for d in self.select("-a", "--platform", "ios")] == ["iphone", "ios-simulator"]
        self.discover.return_value = [self.LOCAL]
        with patch.dict("os.environ", {"ADB_SERVER_SOCKET": "tcp:192.0.2.20:5037"}):
            assert [d.id for d in self.select("-a")] == ["iphone", "ios-simulator", "android-api36", "android-api35"]

    def test_android_serial_selects_the_entry_that_replaces_the_discovered_device(self):
        with patch.dict("os.environ", {"ADB_SERVER_SOCKET": "tcp:192.0.2.20:5037", "ANDROID_SERIAL": "emulator-5554"}):
            assert [d.id for d in self.select()] == ["android-api36"]

    def test_options_win_over_the_entry(self):
        [phone] = self.select("-d", "iphone", "--frida-host", "192.0.2.99", "--kind", "simulator", "--udid", "UDID", "--frida-target", "App", "--bundle-id", "a.b")
        assert (phone.id, phone.frida_host, phone.kind, phone.appium_udid, phone.frida_target, phone.bundle_id) == ("iphone", "192.0.2.99:27042", "simulator", "UDID", "App", "a.b")
        [api36] = self.select("-d", "android-api36", "--adb-host", "192.0.2.99")
        assert (api36.adb_server, api36.serial) == ("192.0.2.99:5037", "emulator-5554")
        self.discover.return_value = []
        assert {(d.team_id, d.bundle_id) for d in self.select("-a", "--team-id", "AB12CD34EF", "--bundle-id", "a.b")} == {("AB12CD34EF", "a.b")}

    def test_entry_without_usb_permissions_stays_the_only_device(self):
        phone = _device.android_device("phone", "R5CT10", adb_server="192.0.2.20:5037", configured=True)
        phone.state = "no permissions; see [http://developer.android.com/tools/device.html]"
        self.discover.return_value = []
        with patch.object(_device_selection, "probe_configured_devices", return_value=[phone]):
            assert self.select() == [phone]

    def test_omitted_options_keep_the_values_of_the_entry(self):
        [simulator] = self.select("-d", "ios-simulator")
        assert (simulator.kind, simulator.frida_target, simulator.bundle_id) == ("simulator", "Gadget", _device.DEFAULT_IOS_BUNDLE_ID)

    @pytest.mark.parametrize(
        ("argv", "message"),
        [
            (["-d", "iphone", "--platform", "android"], "--platform android excludes .* iphone is ios"),
            (["-d", "android-api36", "--frida-host", "192.0.2.99"], "android-api36 is an adb entry"),
            (["-d", "iphone", "-d", "ios-simulator", "--frida-host", "192.0.2.99"], "needs a single -d"),
            ([], "Several devices available"),
        ],
    )
    def test_rejects_conflicting_options(self, argv, message):
        with pytest.raises(SystemExit, match=message):
            self.select(*argv)


class TestConfiguredDeviceRuns:
    @pytest.fixture(autouse=True)
    def entries(self, device_config):
        device_config.write_text(CONFIG)
        self.iphone, self.simulator, self.api36, self.api35 = _device_config.load_device_config()
        self.api36.state = self.api35.state = "ready"

    def test_environment_carries_the_adb_server_of_each_device(self):
        local = _device.android_device("emulator-5554", "emulator-5554")
        with patch.dict("os.environ", {"ADB_SERVER_SOCKET": "tcp:local:5037"}):
            envs = [_device_tests._integration_env(d, "http://192.0.2.20:4723") for d in (local, self.api36)]
            with patch.object(_device_tests, "android_installed_apps", return_value=set()):
                command, agent_env, _ = _device_tests._agent_test_command(self.api36, "")
        assert [(env["ADB_SERVER_SOCKET"], env["ANDROID_SERIAL"]) for env in envs] == [("tcp:local:5037", "emulator-5554"), ("tcp:192.0.2.20:5037", "emulator-5554")]
        assert agent_env["ADB_SERVER_SOCKET"] == "tcp:192.0.2.20:5037"
        assert command == ["npm", "run", "test:android", "--", "-D", "emulator-5554"]

    def test_appium_of_an_adb_entry_is_on_its_host_unless_given(self):
        with patch.object(_device_selection, "appium_reachable", return_value=True), patch.dict("os.environ", {"APPIUM_URL": "http://local:4723"}):
            assert _device_selection.ready_appium_url(parse_args("restart"), self.api35) == "http://192.0.2.20:4723"
            assert _device_selection.ready_appium_url(parse_args("restart", "--appium", "192.0.2.99"), self.api35) == "http://192.0.2.99:4723"
            assert _device_selection.ready_appium_url(parse_args("restart", "--appium", "192.0.2.99"), self.iphone) == "http://192.0.2.99:4723"

    def test_gadget_entry_uses_its_webdriveragent(self):
        with patch.object(_device_selection, "appium_reachable", return_value=True) as reachable, patch.object(_device_selection, "WdaBridge") as bridge:
            assert _device_selection.ready_appium_url(parse_args("restart"), self.iphone) == bridge.return_value.url
        reachable.assert_called_once_with("http://192.0.2.10:8100")
        bridge.assert_called_once_with("http://192.0.2.10:8100")
        with patch.object(_device_selection, "appium_reachable", return_value=False), pytest.raises(RuntimeError, match=r"WebDriverAgent not reachable at http://192\.0\.2\.10:8100"):
            _device_selection.ready_appium_url(parse_args("restart"), self.iphone)

    @pytest.mark.parametrize(("command", "run"), [("test-agent", "cmd_test_agent"), ("test-integration", "cmd_test_integration")])
    def test_unreachable_entry_fails_while_the_others_run(self, command, run, capsys):
        self.api35.state = "offline (no adb server at 192.0.2.20:5038)"
        with (
            patch.object(_device_tests, "select_devices", return_value=[self.api36, self.api35]),
            patch.object(_device_tests, "android_installed_apps", return_value=set()),
            patch.object(_device_selection, "appium_reachable", return_value=True),
            patch("subprocess.run", return_value=MagicMock(returncode=0, stdout="passed\n")) as subprocess_run,
        ):
            assert getattr(devices_cli, run)(parse_args(command, "-a"), []) == 1
        subprocess_run.assert_called_once()
        output = capsys.readouterr().out
        assert "not reachable: offline (no adb server at 192.0.2.20:5038)" in output
        assert "passed  android-api36" in output and "FAILED  android-api35" in output

    def test_prepare_runs_once_per_adb_server(self):
        second = _device.android_device("second", "emulator-5556", adb_server="192.0.2.20:5037", configured=True)
        second.state = "ready"
        with (
            patch.object(devices_cli, "select_devices", return_value=[self.api36, self.api35, second]),
            patch("subprocess.run", return_value=MagicMock(returncode=0)) as run,
        ):
            assert devices_cli.cmd_prepare(parse_args("prepare")) == 0
        assert sorted((call.kwargs["env"]["ADB_SERVER_SOCKET"], call.args[0][3:]) for call in run.call_args_list) == [
            ("tcp:192.0.2.20:5037", ["-s", "emulator-5554", "-s", "emulator-5556"]),
            ("tcp:192.0.2.20:5038", ["-s", "R5CT10"]),
        ]

    def test_install_runs_on_android_devices_at_the_same_time(self, tmp_path, capsys):
        (tmp_path / "dist").mkdir()
        (tmp_path / "dist" / "value-passing-java.apk").write_bytes(b"apk")
        both_started = threading.Barrier(2, timeout=10)

        def install(device, *_args, **_kwargs):
            both_started.wait()
            if device is self.api35:
                raise subprocess.TimeoutExpired("adb", 300)
            return True

        with (
            patch.object(_device_apps, "ANDROID_TARGET_APPS_DIR", tmp_path),
            patch.object(_device_apps, "_split_app_targets", return_value=([self.api36, self.api35], [], ["value-passing-java"], [], [])),
            patch.object(_device_apps, "_install_android_app", side_effect=install),
        ):
            assert _device_apps.cmd_install(parse_args("install")) == 1
        output = capsys.readouterr().out
        assert "ready   android-api36" in output
        assert "FAILED  android-api35" in output

    def test_install_reports_an_unreachable_entry_as_failed(self, capsys):
        self.api36.state = "offline (emulator-5554 not attached)"
        with patch.object(_device_apps, "select_devices", return_value=[self.api36]), pytest.raises(SystemExit) as exit_info:
            _device_apps.cmd_install(parse_args("install"))
        assert exit_info.value.code == 1
        assert "android-api36: not reachable: offline (emulator-5554 not attached)" in capsys.readouterr().err

    def test_probe_tells_a_missing_adb_server_from_a_missing_device(self):
        with patch.object(_devices, "tcp_reachable", return_value=False):
            assert _devices.probe_configured_devices([self.api36])[0].state == "offline (no adb server at 192.0.2.20:5037)"
        with patch.object(_devices, "tcp_reachable", return_value=True), patch.object(_devices, "adb_devices", return_value=[("emulator-5556", "device")]):
            assert _devices.probe_configured_devices([self.api36])[0].state == "offline (emulator-5554 not attached)"

    @pytest.mark.parametrize(
        ("gadget_state", "wda_ready", "state"),
        [
            ("ready (Gadget)", True, "ready (app open)"),
            ("ready (Gadget)", False, "ready (app open, no WebDriverAgent)"),
            ("offline (port closed)", True, "ready (app closed)"),
            ("offline (port closed)", False, "offline (no WebDriverAgent)"),
            ("unresponsive (timeout)", True, "unresponsive (timeout)"),
            ("unresponsive (timeout)", False, "unresponsive (timeout), no WebDriverAgent"),
        ],
    )
    def test_state_of_a_gadget_entry_tells_a_closed_app_from_an_unreachable_device(self, gadget_state, wda_ready, state):
        def probe_gadget(device):
            device.state = gadget_state

        with patch.object(_devices, "probe_remote_frida", side_effect=probe_gadget), patch.object(_devices, "appium_reachable", return_value=wda_ready) as reachable:
            assert _devices.probe_configured_devices([self.iphone])[0].state == state
        reachable.assert_called_once_with("http://192.0.2.10:8100")


class TestWdaBridge:
    @pytest.fixture(scope="class")
    @classmethod
    def running_bridge(cls):
        calls: list[tuple[str, str, object]] = []

        class FakeWda(BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                pass

            def _answer(self):
                raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                calls.append((self.command, self.path, json.loads(raw) if raw else None))
                status, value = {
                    "/session": (200, {"sessionId": "S1", "capabilities": {"device": "iphone"}}),
                    "/wda/activeAppInfo": (200, {"bundleId": "a.b", "pid": 7}),
                    "/session/S1/wda/apps/state": (200, 2),
                    "/session/S1/element": (404, {"error": "no such element"}),
                }.get(self.path, (200, None))
                self.send_response(status)
                self.end_headers()
                self.wfile.write(json.dumps({"value": value}).encode())

            do_GET = do_POST = do_DELETE = _answer

        server = ThreadingHTTPServer(("127.0.0.1", 0), FakeWda)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        bridge = _wda_bridge.WdaBridge(f"http://127.0.0.1:{server.server_address[1]}")
        yield bridge, calls
        for running in (bridge, server):
            running.shutdown()
            running.server_close()

    @pytest.fixture
    def calls(self, running_bridge):
        self.bridge, calls = running_bridge
        calls.clear()
        return calls

    def request(self, method: str, path: str, body: object = None):
        response = urllib3.request(method, self.bridge.url + path, json=body, timeout=5)
        return response.status, response.json()

    def test_session_drops_the_capabilities_of_appium(self, calls):
        status, result = self.request("POST", "/session", {"capabilities": {"alwaysMatch": {"appium:udid": "X"}}})
        assert (status, result["value"]["sessionId"]) == (200, "S1")
        assert calls == [("POST", "/session", {"capabilities": {"alwaysMatch": {"shouldWaitForQuiescence": False}}})]

    @pytest.mark.parametrize(
        ("script", "action"),
        [
            ("mobile: terminateApp", "terminate"),
            ("mobile: activateApp", "activate"),
            ("mobile: queryAppState", "state"),
        ],
    )
    def test_starts_stops_and_queries_apps(self, calls, script, action):
        body = {"script": script, "args": [{"appId": "a.b", "bundleId": "a.b"}]}
        assert self.request("POST", "/session/S1/execute/sync", body)[0] == 200
        assert calls == [("POST", f"/session/S1/wda/apps/{action}", {"bundleId": "a.b"})]

    def test_reads_the_active_app_and_rejects_unknown_scripts(self, calls):
        assert self.request("POST", "/session/S1/execute/sync", {"script": "mobile: activeAppInfo", "args": []})[1]["value"]["pid"] == 7
        status, result = self.request("POST", "/session/S1/execute/sync", {"script": "mobile: shake", "args": []})
        assert (status, result["value"]["error"]) == (404, "unknown command")
        assert calls == [("GET", "/wda/activeAppInfo", None)]

    def test_passes_other_calls_and_errors_through(self, calls):
        body = {"using": "accessibility id", "value": "Start"}
        assert self.request("POST", "/session/S1/element", body) == (404, {"value": {"error": "no such element"}})
        assert self.request("DELETE", "/session/S1")[0] == 200
        assert calls == [("POST", "/session/S1/element", body), ("DELETE", "/session/S1", None)]

    def test_reports_an_unreachable_webdriveragent(self, calls):
        with patch.object(self.bridge, "wda_url", "http://127.0.0.1:1"):
            status, result = self.request("GET", "/status")
        assert status == 500
        assert "no valid answer from WebDriverAgent at http://127.0.0.1:1" in result["value"]["message"]
