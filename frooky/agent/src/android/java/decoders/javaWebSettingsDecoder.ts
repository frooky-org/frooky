import type { DecoderFactory, Member } from "../../../shared/decoders/decoderTypes";
import type { MemberChoice } from "../../../shared/decoders/membersDecoder";
import { membersDecoder } from "../../../shared/decoders/membersDecoder";
import { borrowAs } from "../javaBridgeWorkarounds";
import { inLocalFrame, JAVA_OBJECT } from "../jni";
import { javaFields, javaMethods } from "./helpers/javaMembers";
import { handleOf, useClassOf, useJavaClass } from "./helpers/javaValues";

const PUBLIC_GETTERS: MemberChoice[] = [
  "getAllowContentAccess",
  "getAllowFileAccess",
  "getAllowFileAccessFromFileURLs",
  "getAllowUniversalAccessFromFileURLs",
  ["getMixedContentMode", { decoder: { constant: { class: "android.webkit.WebSettings", fields: "MIXED_CONTENT_*" } } }],
  "getSafeBrowsingEnabled",
];

// The object in which WebView keeps the settings. Native code calls its getter by this name, so it isn't obfuscated.
const AW_SETTINGS = "org.chromium.android_webview.AwSettings";
const IS_JAVASCRIPT_ENABLED = "getJavaScriptEnabledLocked";

// getJavaScriptEnabled() needs a lock that setJavaScriptEnabled() holds while it waits for the main thread: called on that
// thread, it would block both forever. The getter behind it only reads the field.
export const webSettings: DecoderFactory = (context) => {
  const publicSettingsOf = membersDecoder(context, { call: PUBLIC_GETTERS });
  const awSettings = javaFields(context.type).find(({ type }) => type === AW_SETTINGS);
  let getter: Member<any> | undefined;

  const isJavaScriptEnabled = (settings: NativePointer): unknown => {
    const object = awSettings!.read(settings);
    if (object.isNull()) return undefined;
    if (!getter) {
      // Only the class loader of WebView has the class.
      useClassOf(borrowAs(object, useJavaClass(JAVA_OBJECT)), AW_SETTINGS);
      getter = javaMethods(AW_SETTINGS).find(({ name }) => name === IS_JAVASCRIPT_ENABLED);
    }
    return getter?.read(object);
  };
  return (value) => {
    const publicSettings = publicSettingsOf(value);
    // A text if a limit is reached.
    if (!awSettings || typeof publicSettings === "string") return publicSettings;
    const javaScriptEnabled = inLocalFrame(() => isJavaScriptEnabled(handleOf(value)));
    return javaScriptEnabled === undefined ? publicSettings : { javaScriptEnabled, ...(publicSettings as object) };
  };
};
