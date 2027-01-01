import textwrap

import pytest

TARGET_APP = "value-passing-release"
MASTG_CLASS = "org.owasp.mastestapp.MastgTest"


@pytest.mark.parametrize("platform", ["android"], indirect=True)
class TestReleaseApp:
    def test_suspend_functions_and_renamed_classes(self, run_frooky, find_matched_events):
        hook_file = textwrap.dedent(f"""\
            hookCollections:
              - javaClass: {MASTG_CLASS}
                hooks:
                  - receiveUserId
                  - loadCachedToken
                  - refreshToken
                  - fetchToken
              # R8 has renamed the subclass of the app
              - javaClass: android.webkit.WebViewClient
                includeSubclasses: true
                hooks:
                  - shouldOverrideUrlLoading
            """)

        run_frooky(hook_file, TARGET_APP)

        def calls(method):
            return [(event["argsIn"][0].get("value"), event["returnValue"]["value"]) for event in find_matched_events({"javaClass": MASTG_CLASS, "method": method})]

        [user_id] = find_matched_events({"javaClass": MASTG_CLASS, "method": "receiveUserId-sbwRR9c"})
        assert user_id["returnValue"]["value"] == "user-42"
        assert [(user, result["value"]) for user, result in calls("loadCachedToken")] == [("alice", "cached-alice")]
        # Without the names of Kotlin's classes, frooky can't tell that the result comes later.
        assert [(user, result["value"]) for user, result in calls("refreshToken")] == [("alice", "COROUTINE_SUSPENDED"), (None, "refreshed-alice")]
        assert [(user, result["value"]) for user, result in calls("fetchToken")] == [("alice", "COROUTINE_SUSPENDED")]

        [override] = find_matched_events({"method": "shouldOverrideUrlLoading"})
        assert override["javaClass"] not in ("android.webkit.WebViewClient", "org.owasp.mastestapp.AppWebViewClient")
