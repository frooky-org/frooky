import pytest

TARGET_APP = "value-passing-java"
MASTG_CLASS = "org.owasp.mastestapp.MastgTest"


@pytest.mark.parametrize("platform", ["android"], indirect=True)
class TestValuePassingJava:
    def test_removing_one_of_several_hooks_keeps_the_others(self, run_frooky_watch, output_records):
        def hook_file(*names):
            hooks = "".join(f"      - method: receiveString\n        params:\n          - [java.lang.String, {name}]\n" for name in names)
            return f"hookCollections:\n  - javaClass: {MASTG_CLASS}\n    hooks:\n{hooks}"

        def recorded_by(frooky):
            events = frooky.click_start_and_collect({"javaClass": MASTG_CLASS, "method": "receiveString"})
            return sorted(event["argsIn"][0]["name"] for event in events)

        frooky = run_frooky_watch(hook_file("A", "B", "C"), TARGET_APP)
        assert recorded_by(frooky) == ["A", "B", "C"]

        frooky.update_hook_file(hook_file("A", "C"))
        assert recorded_by(frooky) == ["A", "C"]

        frooky.update_hook_file(hook_file("C"))
        assert recorded_by(frooky) == ["C"]

        frooky.update_hook_file(hook_file("A", "B", "C"))
        assert recorded_by(frooky) == ["A", "B", "C"]

        versions = [record for record in output_records() if record["type"] == "hook-file" and record["path"].endswith("hooks.yaml")]
        assert [record["state"] for record in versions] == ["loaded", "reloaded", "reloaded", "reloaded"]
        assert versions[0]["sha256"] == versions[-1]["sha256"] != versions[1]["sha256"]
