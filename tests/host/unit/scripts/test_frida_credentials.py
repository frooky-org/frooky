from __future__ import annotations

import json
import re
import shutil
import socket
import ssl
import sys
import threading
import traceback
import zipfile
from contextlib import contextmanager
from pathlib import Path

import generate_frida_credentials as generate
import pytest
import target_apps
from device_lib import _device_apps, _device_config, _frida_gadget
from device_lib._device_config import FridaCredentials, frida_credentials, load_device_config, without_frida_section
from release_lib import _baseline

SCRIPTS = Path(__file__).resolve().parents[4] / "scripts"

ENTRIES = "# my devices\niphone: { gadget: 192.0.2.10 }\n"
KEY = "-----BEGIN PRIVATE KEY-----\nBBBB\n-----END PRIVATE KEY-----\n"
CERTIFICATE = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n"

pytestmark = pytest.mark.skipif(shutil.which("openssl") is None or sys.platform == "win32", reason="needs openssl and the permissions of files")


@pytest.fixture(autouse=True)
def config(tmp_path, monkeypatch):
    monkeypatch.delenv("FRIDA_TOKEN", raising=False)
    monkeypatch.delenv("FRIDA_CERTIFICATE", raising=False)
    monkeypatch.setattr(_device_config, "DEVICE_CONFIG_PATH", tmp_path / "frooky-devices.yaml")
    return tmp_path / "frooky-devices.yaml"


@pytest.fixture(autouse=True)
def no_real_builds(tmp_path, monkeypatch):
    """`make clean` and the permissions would change the target apps of this repository."""
    monkeypatch.setattr(target_apps, "_run_make", lambda *_: pytest.fail("the test runs make"))
    monkeypatch.setattr(target_apps, "artifact_path", lambda *_: tmp_path / "dist" / "app.apk")


def run_generator(monkeypatch, *argv):
    monkeypatch.setattr(sys, "argv", ["generate_frida_credentials.py", *map(str, argv)])
    return generate.main()


class TestGenerate:
    def test_the_config_gets_everything_and_is_private(self, config, monkeypatch, capsys):
        config.write_text(ENTRIES)
        assert run_generator(monkeypatch) == 0

        assert config.read_text().startswith(ENTRIES)
        assert config.stat().st_mode & 0o777 == 0o600
        assert [device.id for device in load_device_config()] == ["iphone"]
        credentials = frida_credentials()
        assert credentials.token and credentials.certificate and credentials.private_key
        output = capsys.readouterr()
        assert "WARNING: the token and the private key are in" in output.err and credentials.token not in output.out + output.err

    def test_the_token_can_stay_out_of_the_file(self, config, monkeypatch, capsys):
        run_generator(monkeypatch, "--print-token")
        assert "token:" not in config.read_text() and frida_credentials().token is None
        token = capsys.readouterr().out.split("export FRIDA_TOKEN=")[1].split()[0]
        monkeypatch.setenv("FRIDA_TOKEN", token)
        assert frida_credentials().token == token

    def test_existing_credentials_are_only_replaced_with_force(self, config, monkeypatch):
        config.write_text(ENTRIES)
        run_generator(monkeypatch)
        first = config.read_text()
        with pytest.raises(SystemExit, match="--force"):
            run_generator(monkeypatch)
        assert config.read_text() == first
        run_generator(monkeypatch, "--force")
        assert config.read_text() != first and config.read_text().count("frida:") == 1

    def test_a_folder_leaves_the_config_alone(self, config, monkeypatch, tmp_path):
        run_generator(monkeypatch, "-o", tmp_path / "own")
        assert not config.exists()
        ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER).load_cert_chain(tmp_path / "own" / "server.pem")
        assert "PRIVATE KEY" not in (tmp_path / "own" / "certificate.pem").read_text()
        with pytest.raises(SystemExit, match="choose another folder"):
            run_generator(monkeypatch, "-o", tmp_path / "own")


class TestSection:
    @pytest.mark.parametrize("after", ["", "# another\nsimulator: { gadget: 192.0.2.20 }\n"])
    def test_removing_it_keeps_everything_else(self, after):
        assert without_frida_section(ENTRIES + generate.frida_section("secret", CERTIFICATE, KEY) + after) == ENTRIES + after

    def test_the_example_works_once_its_comment_signs_are_removed(self, config):
        example = (SCRIPTS.parent / "frooky-devices.yaml.example").read_text()
        start = example.index("# frida:")
        config.write_text(example[:start] + re.sub("^# ", "", example[start:], flags=re.MULTILINE))
        (config.parent / "certificate.pem").write_text(CERTIFICATE)
        (config.parent / "key.pem").write_text(KEY)
        assert frida_credentials() == FridaCredentials("<secret>", CERTIFICATE, KEY)
        assert len(load_device_config()) == 4

    def test_the_variables_of_frida_come_first(self, config, monkeypatch):
        config.write_text(generate.frida_section("secret", CERTIFICATE, KEY))
        other = CERTIFICATE.replace("AAAA", "CCCC")
        monkeypatch.setenv("FRIDA_TOKEN", "other")
        monkeypatch.setenv("FRIDA_CERTIFICATE", other)
        assert frida_credentials().env() == {"FRIDA_TOKEN": "other", "FRIDA_CERTIFICATE": other}

    @pytest.mark.parametrize("content", ['frida:\n  token: "S3CRET', "frida: { token: *S3CRET }", "frida: { private-key: S3CRET }", "frida: { private-key: 'S3CRET\0' }"])
    def test_errors_never_show_a_secret(self, config, content):
        config.write_text(content)
        with pytest.raises(_device_config.DeviceConfigError) as error:
            frida_credentials()
        assert "S3CRET" not in "".join(traceback.format_exception(error.value)).replace(content, "")

    @pytest.mark.parametrize(
        ("content", "message"),
        [
            ("frida: secret", "expected token, certificate, private-key"),
            ("frida: { key: x }", "unknown key 'key'"),
            ("frida: { token: 1234 }", "'token' must be text"),
            ("frida: { certificate: missing.pem }", "'certificate' is neither PEM nor the path of a file"),
            ("frida: { certificate: '-----BEGIN PRIVATE KEY-----' }", "'certificate' must be only a certificate"),
            ("frida: { private-key: '-----BEGIN CERTIFICATE-----' }", "'private-key' must be only a private key"),
            ("frida: { certificate: '-----BEGIN X-----' }", "'certificate' must be only a certificate"),
        ],
    )
    def test_errors_name_the_section(self, config, content, message):
        config.write_text(content)
        with pytest.raises(_device_config.DeviceConfigError, match=f"^frooky-devices.yaml: section 'frida': .*{message}"):
            frida_credentials()

    def test_secrets_arent_in_its_text_and_the_key_isnt_passed_on(self):
        credentials = FridaCredentials("secret", CERTIFICATE, KEY)
        assert "secret" not in repr(credentials) and "PRIVATE" not in repr(credentials)
        assert "PRIVATE" not in str([credentials.options(), credentials.env()])

    @pytest.mark.parametrize("supported", [True, False])
    def test_an_earlier_version_gets_a_config_that_it_can_read(self, config, tmp_path, monkeypatch, supported):
        config.write_text(ENTRIES + generate.frida_section("secret", CERTIFICATE, KEY))
        monkeypatch.setattr(_baseline, "ROOT", tmp_path)
        reader = tmp_path / "copy" / "scripts" / "device_lib" / "_device_config.py"
        reader.parent.mkdir(parents=True)
        reader.write_text("FRIDA_SECTION" if supported else "")
        _baseline._copy_device_config(tmp_path / "copy")
        assert ("secret" in (tmp_path / "copy" / "frooky-devices.yaml").read_text()) == supported


class TestBuild:
    def test_the_gadget_gets_the_token_and_the_certificate_with_its_key(self, monkeypatch):
        assert target_apps.gadget_security() == {}
        run_generator(monkeypatch)
        security = target_apps.gadget_security()
        assert security["token"] == frida_credentials().token
        assert "BEGIN CERTIFICATE" in security["certificate"] and "PRIVATE KEY" in security["certificate"]

    def test_a_missing_or_wrong_key_stops_the_build(self, config, monkeypatch):
        run_generator(monkeypatch)
        certificate = frida_credentials().certificate
        assert certificate
        run_generator(monkeypatch, "--force")
        key = frida_credentials().private_key
        assert key
        config.write_text(generate.frida_section("secret", certificate, key))
        with pytest.raises(SystemExit, match="isn't the one of the certificate"):
            target_apps.gadget_security()
        (config.parent / "certificate.pem").write_text(certificate)
        config.write_text("frida: { certificate: certificate.pem }")
        with pytest.raises(SystemExit, match="needs the `private-key`"):
            target_apps.gadget_security()

    def test_make_gets_only_the_path_of_a_private_file(self, monkeypatch, tmp_path):
        seen = {}

        def fake_make(cwd, target, app, make_vars):
            path = Path(target_apps.os.environ["FROOKY_GADGET_SECURITY"])
            seen.update(content=json.loads(path.read_text()), mode=path.stat().st_mode & 0o777, path=path)
            return 0

        monkeypatch.setattr(target_apps, "_run_make", fake_make)
        assert target_apps._build_app(tmp_path, "app", [], {"token": "secret"}) == 0
        assert (seen["content"], seen["mode"]) == ({"token": "secret"}, 0o600)
        assert not seen["path"].exists() and "FROOKY_GADGET_SECURITY" not in target_apps.os.environ

    def test_other_credentials_need_a_new_build_and_arent_in_the_stamp(self):
        options = {"platform": "ios", "sdk": "device", "gadget": True, "gum_graft": True, "gadget_address": "0.0.0.0", "gadget_port": 27042, "frida_version": "17.0.0", "team_id": None}
        without, first, second = (target_apps.build_options_dict(**options, security=security) for security in ({}, {"token": "first"}, {"token": "second"}))
        assert "gadget_security" not in without
        assert first != second and "first" not in json.dumps(first)


@contextmanager
def server(pem: Path | None):
    """Answers one request per connection, with TLS if it has a certificate."""
    with socket.create_server(("127.0.0.1", 0)) as listener:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER) if pem else None
        if context and pem:
            context.load_cert_chain(pem)

        def answer(connection):
            with connection:
                try:
                    stream = context.wrap_socket(connection, server_side=True) if context else connection
                    # Like Frida, which waits for the end of a request.
                    if stream.recv(1024).startswith(b"GET "):
                        stream.sendall(b"HTTP/1.1 101 Switching Protocols\r\n\r\n")
                    else:
                        stream.recv(1024)
                except OSError:
                    pass

        def accept():
            while True:
                try:
                    connection, _ = listener.accept()
                except OSError:
                    return
                threading.Thread(target=answer, args=(connection,), daemon=True).start()

        threading.Thread(target=accept, daemon=True).start()
        yield f"127.0.0.1:{listener.getsockname()[1]}"


@pytest.mark.parametrize(("server_tls", "client_tls", "state"), [(True, True, "open"), (False, False, "open"), (True, False, "mismatch"), (False, True, "mismatch")])
def test_the_probe_finds_out_if_only_one_side_uses_tls(monkeypatch, tmp_path, server_tls, client_tls, state):
    run_generator(monkeypatch, "-o", tmp_path / "tls")
    monkeypatch.setattr(_frida_gadget, "LOCAL_HOSTS", ())
    monkeypatch.setattr(_frida_gadget, "frida_credentials", lambda: FridaCredentials(certificate=CERTIFICATE if client_tls else None))
    with server(tmp_path / "tls" / "server.pem" if server_tls else None) as address:
        assert _frida_gadget.frida_port_state(address, timeout=0.3) == state


@pytest.mark.parametrize("server_tls", [True, False])
def test_an_open_local_gadget_needs_no_credentials(monkeypatch, tmp_path, server_tls):
    run_generator(monkeypatch, "-o", tmp_path / "tls")
    credentials = FridaCredentials("secret", CERTIFICATE)
    monkeypatch.setattr(_frida_gadget, "frida_credentials", lambda: credentials)
    with server(tmp_path / "tls" / "server.pem" if server_tls else None) as address:
        assert _frida_gadget.gadget_credentials(address) == (credentials if server_tls else FridaCredentials())
        assert _frida_gadget.frida_port_state(address, timeout=0.3) == "open"


@pytest.mark.parametrize(("address", "secured"), [("127.0.0.1", False), ("0.0.0.0", True)])
def test_only_a_gadget_on_the_network_is_built_with_credentials(monkeypatch, address, secured):
    run_generator(monkeypatch)
    built = {}
    monkeypatch.setattr(target_apps, "_hide_credentials", lambda *_: None)
    monkeypatch.setattr(target_apps, "_build_app", lambda cwd, app, make_vars, security: built.update(security) or 0)
    monkeypatch.setattr(sys, "argv", ["target_apps.py", "build", "-p", "android", "--gadget", "--gadget-address", address, "value-passing-java"])
    assert target_apps.main() == 0
    assert bool(built) == secured


@pytest.mark.parametrize(("state", "advice"), [("mismatch", "other token or certificate in the app: build and install it again"), ("closed", "offline (port closed): is the app open?")])
def test_an_error_says_why_a_gadget_isnt_ready(monkeypatch, state, advice):
    monkeypatch.setattr(_frida_gadget, "_probe_frida_websocket", lambda *_, **__: state)
    assert _frida_gadget.why_not_ready("192.0.2.10:27042") == advice


def built_app(folder: Path, platform: str, interaction: dict[str, str]) -> Path:
    config = json.dumps({"interaction": interaction})
    if platform == "android":
        app = folder / "app.apk"
        with zipfile.ZipFile(app, "w") as apk:
            apk.writestr("lib/x86_64/libfrida-gadget.config.so", config)
        return app
    app = folder / "app.app"
    (app / "Frameworks").mkdir(parents=True)
    (app / "Frameworks" / "FridaGadget.dylib").touch()
    (app / "Info.plist").touch()
    (app / "FridaGadget.config").write_text(config)
    return app


class TestCredentialsInBuiltApps:
    @pytest.mark.parametrize("platform", ["android", "ios"])
    @pytest.mark.parametrize(("installed", "keep", "removed"), [(True, False, True), (True, True, False), (False, False, False)])
    def test_they_are_removed_once_the_app_is_installed(self, tmp_path, platform, installed, keep, removed):
        app = built_app(tmp_path, platform, {"token": "secret"})
        _device_apps._remove_installed_credentials([app], installed, keep)
        left = [path for path in tmp_path.rglob("*") if path.is_file() and b"secret" in path.read_bytes()]
        assert bool(left) != removed
        if platform == "ios":
            assert _device_apps.is_installable(app) != removed and (app / "Info.plist").exists()

    @pytest.mark.parametrize("platform", ["android", "ios"])
    def test_an_app_without_them_is_kept(self, tmp_path, platform):
        app = built_app(tmp_path, platform, {"address": "127.0.0.1"})
        _device_apps._remove_installed_credentials([app], True, False)
        assert app.exists() and not _device_apps.has_credentials(app)

    @pytest.mark.parametrize("build_succeeds", [True, False])
    def test_the_build_folder_of_android_is_deleted(self, tmp_path, monkeypatch, build_succeeds):
        run_generator(monkeypatch)
        targets = []

        def fake_make(cwd, target, app, make_vars=None):
            targets.append(target)
            return 0 if build_succeeds or target == "clean" else 1

        monkeypatch.setattr(target_apps, "_run_make", fake_make)
        (tmp_path / "dist").mkdir()
        monkeypatch.setattr(sys, "argv", ["target_apps.py", "build", "-p", "android", "--gadget", "--gadget-address", "0.0.0.0", "value-passing-java"])
        if build_succeeds:
            target_apps.main()
        else:
            with pytest.raises(SystemExit, match="failed"):
                target_apps.main()
        assert targets == ["build", "clean"]
        assert (tmp_path / "dist").stat().st_mode & 0o777 == 0o700
