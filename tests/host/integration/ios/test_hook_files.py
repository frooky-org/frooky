import pytest

TARGET_APP = "value-passing"


def _hook_file(path, selector):
    path.write_text(f'hookCollections:\n  - objcClass: MastgObjcTest\n    hooks: ["{selector}"]\n', encoding="utf8")
    return path


@pytest.mark.parametrize("platform", ["ios"], indirect=True)
class TestHookFiles:
    # The app must not have created a NativeCallback yet, so this can't be an agent test.
    def test_several_hook_files_with_objc_hooks_record_their_events(self, run_frooky, find_matched_events, tmp_path):
        run_frooky([_hook_file(tmp_path / "string.yaml", "-receiveString:"), _hook_file(tmp_path / "int.yaml", "-receiveInt:")], TARGET_APP)

        assert find_matched_events({"objcClass": "MastgObjcTest", "method": "-receiveString:"})
        assert find_matched_events({"objcClass": "MastgObjcTest", "method": "-receiveInt:"})

    def test_changes_with_watch_apply_to_objc_swift_and_native_hooks(self, run_frooky_watch, output_records):
        objc = '  - objcClass: MastgObjcTest\n    hooks: ["-receiveString:"]\n'
        swift = "  - swiftType: MASTestApp.MastgSwiftService\n    hooks:\n      - token()\n"
        native = "  - module: libcommonCrypto.dylib\n    hooks: [CC_SHA256]\n"

        def hook_file(*collections):
            return "hookCollections:\n" + "".join(collections)

        def recorded_by(frooky):
            # iOS calls CC_SHA256 too. The hook on mastgTest() is one of the fixture.
            names = [event.get("method") or event["symbol"] for event in frooky.click_start_and_collect({}) if event["kind"] != "native" or event["argsIn"][0]["value"] == "frooky"]
            return sorted(name for name in names if not name.startswith("mastgTest"))

        frooky = run_frooky_watch(hook_file(objc, swift, native), TARGET_APP)
        assert recorded_by(frooky) == ["-receiveString:", "CC_SHA256", "token()"]

        frooky.update_hook_file(hook_file(objc))
        assert recorded_by(frooky) == ["-receiveString:"]

        frooky.update_hook_file(f"{hook_file(objc)}    hooks: [", is_valid=False)
        assert recorded_by(frooky) == ["-receiveString:"]

        frooky.update_hook_file(hook_file(native, swift, objc))
        assert recorded_by(frooky) == ["-receiveString:", "CC_SHA256", "token()"]

        versions = [record["state"] for record in output_records() if record["type"] == "hook-file" and record["path"].endswith("hooks.yaml")]
        assert versions == ["loaded", "reloaded", "reloaded"]
