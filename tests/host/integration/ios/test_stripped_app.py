import os
import textwrap

import pytest

TARGET_APP = "value-passing-release"
MODULE = "MASTestApp"
FROOKY_LOG = "frooky.log"
ON_DEVICE = bool(os.environ.get("IOS_FRIDA_DEVICE") or os.environ.get("IOS_FRIDA_HOST")) and not os.environ.get("IOS_IS_SIMULATOR")


@pytest.mark.parametrize("platform", ["ios"], indirect=True)
class TestStrippedApp:
    def test_hooks_of_apple_apis_and_objc_methods_work_and_the_apps_swift_methods_are_warned_about(self, run_frooky, find_matched_events, tmp_path):
        hook_file = textwrap.dedent("""\
            hookCollections:
              # Foundation exports its methods
              - swiftType: Foundation.URL
                hooks:
                  - init(string:)
              # the Objective-C runtime names the methods of an Objective-C class, also one written in Swift
              - objcClass: MastgObjcTest
                hooks:
                  - "-receiveString:"
              # the app's own Swift class: found by its type metadata, which heap allocation keeps in a release build,
              # but its methods have no symbols
              - swiftType: MastgSwiftService
                hooks:
                  - greet
              - module: libcommonCrypto.dylib
                settings:
                  callerFilter: { startsWith: MASTestApp }
                hooks:
                  - symbol: CC_SHA256
                    params:
                      - [const void *, data, { slice: { length: len }, decoder: string }]
                      - [uint32_t, len]
                      - [unsigned char *, md, { direction: out, slice: { length: 32 }, decoder: hex }]
            """)

        run_frooky(hook_file, TARGET_APP)

        urls = {url["argsIn"][0]["value"] for url in find_matched_events({"swiftType": "Foundation.URL", "method": "init(string:)"})}
        assert {"https://mas.owasp.org/?token=abc", "https://mas.owasp.org/MASTG/"} <= urls, urls
        received = find_matched_events({"objcClass": "MastgObjcTest", "method": "-receiveString:"})
        received_args = [event.get("argsIn") for event in received]
        assert [{"type": "id", "objectClass": "NSString", "value": "Welcome OWASP MASCon"}] in received_args, received_args
        [digest] = find_matched_events({"module": "libcommonCrypto.dylib", "symbol": "CC_SHA256"})
        assert [arg.get("value") for arg in digest["argsIn"]] == ["frooky", 6]
        assert digest["argsOut"][0]["value"] == "0xe710c5b88dc209bb723ca261d2a1828cc1089fd23f9f81e92a079e0111219afc"
        assert not find_matched_events({"swiftType": f"{MODULE}.MastgSwiftService"})

        # Collapse terminal line wraps before substring checks.
        output = " ".join((tmp_path / FROOKY_LOG).read_text(encoding="utf8", errors="replace").split())
        assert "No hookable method of Swift type 'MastgSwiftService' matches greet: " in output, output
        assert "has no Swift symbols, as a build for release strips them" in output, output

    def test_hooks_of_framework_apis_objc_methods_of_swift_classes_and_methods_of_swift_protocols_work(self, run_frooky, find_matched_events):
        hook_file = textwrap.dedent("""\
            hookCollections:
              # the framework exports its public API, also when the app is stripped
              - swiftType: MastgSDK.MastgAnalytics
                hooks:
                  - init(apiKey:)
                  - track(event:properties:)
              # an @objc method of a Swift class, by the class's mangled Objective-C name
              - objcClass: _TtC10MASTestApp12MastgSession
                hooks:
                  - "-didLogIn:"
              # a method that iOS calls, by the protocol that a Swift class of the app implements
              - objcClass: NSURLSessionDataDelegate
                hooks:
                  - "-URLSession:dataTask:didReceiveData:"
              # a method of Foundation that a subclass of the app calls
              - swiftType: Foundation.JSONDecoder
                hooks:
                  - decode(_:from:)
              # a method of the app's own types that a protocol of Swift declares
              - swiftType: MASTestApp.*
                hooks:
                  - encode(to:)
            """)

        run_frooky(hook_file, TARGET_APP)

        [init_event] = find_matched_events({"swiftType": "MastgSDK.MastgAnalytics", "method": "init(apiKey:)"})
        assert [arg.get("value") for arg in init_event["argsIn"]] == ["frooky-api-key"], init_event
        [track] = find_matched_events({"swiftType": "MastgSDK.MastgAnalytics", "method": "track(event:properties:)"})
        assert [arg.get("value") for arg in track["argsIn"]] == ["login", {"user": "admin"}], track
        assert track["returnValue"]["value"] is True, track
        assert init_event["objectId"] == track["objectId"], (init_event, track)
        # Only the call through NotificationCenter: Swift code calls the method's Swift implementation directly.
        [login] = find_matched_events({"objcClass": "MASTestApp.MastgSession", "method": "-didLogIn:"})
        assert "MastgSessionDidLogIn" in str(login["argsIn"]), login
        [received] = find_matched_events({"method": "-URLSession:dataTask:didReceiveData:"})
        assert (received["objcClass"], received["objectClass"]) == ("NSURLSessionDataDelegate", "MASTestApp.MastgDownload"), received
        assert received["argsIn"][2] == {"type": "id", "objectClass": "NSData", "value": "frooky"}, received
        decoded = [(event.get("objectClass"), event["argsIn"][0]["value"]) for event in find_matched_events({"swiftType": "Foundation.JSONDecoder"})]
        assert (None, "Swift.Array<MASTestApp.DemoResult>") in decoded, decoded
        # The optimized app calls `super.decode` by an address that it looks up, which an iPhone without a jailbreak can't show.
        if not ON_DEVICE:
            assert ("MASTestApp.MastgApiDecoder", "Swift.Dictionary<Swift.String, Swift.String>") in decoded, decoded
        encoded = find_matched_events({"method": "encode(to:)"})
        assert {"MASTestApp.DemoResult", "MASTestApp.Status"} == {event["swiftType"] for event in encoded}, encoded
        assert all(event["argsIn"][0]["name"] == "to" and "symbol" not in event and "exception" not in event for event in encoded), encoded
