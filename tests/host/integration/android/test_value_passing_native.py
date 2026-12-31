import textwrap
from pathlib import Path

import pytest

TARGET_APP = "value-passing-native"
SCRIPTS = Path(__file__).parent / "scripts"


@pytest.mark.parametrize("platform", ["android"], indirect=True)
class TestValuePassingNative:
    def test_hook_on_a_loading_library_records_its_constructor_while_another_thread_is_in_a_hook(self, run_frooky_spawn, find_matched_events):
        """A hook on a function of a library that frooky installs while the library loads is active before its
        constructor runs, also while another thread is in a hook callback, which keeps Frida from committing it."""
        hook_file = textwrap.dedent("""\
            hookCollections:
              - module: libloadTime.so
                settings:
                  installEarly: true
                hooks:
                  - symbol: load_time_constructor
                  - symbol: JNI_OnLoad
        """)
        run_frooky_spawn(hook_file, TARGET_APP, user_scripts=[SCRIPTS / "hold_interceptor_transaction.js"])

        assert len(find_matched_events({"module": "libloadTime.so", "symbol": "load_time_constructor"})) == 1
        assert len(find_matched_events({"module": "libloadTime.so", "symbol": "JNI_OnLoad"})) == 1

    def test_a_cpp_exception_passes_hooked_functions(self, run_frooky, find_matched_events):
        """The C++ runtime of the app aborts the app if it can't unwind the stack past the trampolines of the hooks."""
        hook_file = textwrap.dedent("""\
            hookCollections:
              - module: libthrowError.so
                hooks:
                  - symbol: parse_port
                    params:
                      - ["char *", text]
                  - symbol: read_config
                    returns: int
                  - symbol: port_or_default
                    params:
                      - ["char *", text]
                    returns: int
                  - symbol: count_down
                    params:
                      - [int, n]
                  - symbol: Java_org_owasp_mastestapp_MastgTest_catchErrorsJNI
                    returns: int
        """)
        run_frooky(hook_file, TARGET_APP)

        assert [event["argsIn"][0]["value"] for event in find_matched_events({"symbol": "parse_port"})] == ["8080", "not-a-port"]
        returned, thrown = find_matched_events({"symbol": "read_config"})
        assert returned["returnValue"]["value"] == 8080
        assert (thrown["exception"], "returnValue" in thrown) == ({"type": "std::invalid_argument", "value": "no port: not-a-port"}, False)
        assert [event["returnValue"]["value"] for event in find_matched_events({"symbol": "port_or_default"})] == [8080, 443]
        assert [event["argsIn"][0]["value"] for event in find_matched_events({"symbol": "count_down"})] == [3, 2, 1, 0]
        assert [event["returnValue"]["value"] for event in find_matched_events({"symbol": "Java_org_owasp_mastestapp_MastgTest_catchErrorsJNI"})] == [8524]

    def test_native_stack_trace_on_another_thread_while_a_library_loads(self, run_frooky_spawn, find_matched_events):
        """While frooky waits for its hooks on a loading library to be committed, another thread's hook still
        captures native frames: the fuzzy backtracer, as the loading thread holds the linker's lock (`linker-busy`)."""
        hook_file = textwrap.dedent("""\
            hookCollections:
              - module: libloadTime.so
                settings:
                  installEarly: true
                hooks:
                  - symbol: load_time_constructor
              - module: libloadStage.so
                settings:
                  installEarly: true
                  nativeStackTrace: true
                hooks:
                  - symbol: report_load_stage
                    params:
                      - ["char *", stage]
        """)
        run_frooky_spawn(hook_file, TARGET_APP, user_scripts=[SCRIPTS / "walk_stack_while_loading.js"])

        assert len(find_matched_events({"module": "libloadTime.so", "symbol": "load_time_constructor"})) == 1
        [other] = find_matched_events({"symbol": "report_load_stage", "argsIn": [{"value": "other-thread"}]})
        assert len(other["stackTrace"]["native"]) > 0
        assert "skipped" not in other["stackTrace"]

    def test_early_hook_on_write_with_java_stack_traces(self, run_frooky_spawn, find_matched_events):
        """Frida wakes its threads with write() while it holds a lock that a hook in JavaScript needs too, so without a
        `callerFilter` the app hangs. Frida's code belongs to no module, so a filter that matches every module drops its calls."""
        hook_file = textwrap.dedent("""\
            hookCollections:
              - module: libc.so
                settings:
                  installEarly: true
                  javaStackTrace: true
                  callerFilter: { matches: "." }
                hooks:
                  - symbol: write
        """)
        run_frooky_spawn(hook_file, TARGET_APP)

        # Calls on threads without Java frames have no `stackTrace`.
        traces = [event.get("stackTrace", {}) for event in find_matched_events({"module": "libc.so", "symbol": "write"})]
        # No Java frames before targetReady; Java frames on later calls confirm the app continued normally.
        assert any(trace.get("skipped") == "before-ready" for trace in traces)
        assert any(trace.get("java") for trace in traces)

    def test_caller_filter_next_to_a_hook_on_mprotect_when_spawning(self, run_frooky_spawn, find_matched_events):
        """A hook with a `callerFilter` is installed after a hook on `mprotect`: the code of the native filter is compiled
        before, as compiling it calls this function."""
        hook_file = textwrap.dedent("""\
            hookCollections:
              - module: libc.so
                hooks:
                  - symbol: mprotect
              - module: libc.so
                settings:
                  callerFilter: { equals: libreceiveString.so }
                hooks:
                  - symbol: fopen
                    params:
                      - ["const char *", pathname]
            """)

        run_frooky_spawn(hook_file, TARGET_APP)

        assert len(find_matched_events({"module": "libc.so", "symbol": "mprotect"})) > 0

    def test_changes_with_watch_apply_to_native_hooks(self, run_frooky_watch):
        def hook_file(*symbols):
            return "hookCollections:\n  - module: libreceiveFundamentalValue.so\n    hooks:\n" + "".join(f"      - {{ symbol: {symbol}, params: [[int, minValue]] }}\n" for symbol in symbols)

        def recorded_by(frooky):
            return sorted(event["symbol"] for event in frooky.click_start_and_collect({"kind": "native"}))

        frooky = run_frooky_watch(hook_file("receive_int", "receive_short"), TARGET_APP)
        assert recorded_by(frooky) == ["receive_int", "receive_short"]

        frooky.update_hook_file(hook_file("receive_int"))
        assert recorded_by(frooky) == ["receive_int"]

        frooky.update_hook_file(f"{hook_file('receive_int')}    hooks: [", is_valid=False)
        assert recorded_by(frooky) == ["receive_int"]

        frooky.update_hook_file(hook_file("receive_short", "receive_int"))
        assert recorded_by(frooky) == ["receive_int", "receive_short"]
