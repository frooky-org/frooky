import type Java from "frida-java-bridge";
import { CallDecoder } from "../../../shared/decoders/fieldsDecoder";
import type { DecodeSettings, DecoderContext, Member } from "../../../shared/decoders/framework/decoderTypes";
import type { MemberChoice } from "../../../shared/decoders/framework/memberChoice";
import { borrowAs } from "../javaBridgeWorkarounds";
import { JAVA_OBJECT } from "../jni";
import { javaFields, javaMethods } from "./helpers/javaMembers";
import { handleOf, useClassOf, useJavaClass } from "./helpers/javaValues";
import { JavaDecoder } from "./javaDecoder";

const PUBLIC_GETTERS: MemberChoice[] = [
  "getAllowContentAccess",
  "getAllowFileAccess",
  "getAllowFileAccessFromFileURLs",
  "getAllowUniversalAccessFromFileURLs",
  ["getMixedContentMode", { decoder: { constant: { class: "android.webkit.WebSettings", names: "MIXED_CONTENT_*" } } }],
  "getSafeBrowsingEnabled",
];

// The object in which WebView keeps the settings. Native code calls its getter by this name, so it isn't obfuscated.
const AW_SETTINGS = "org.chromium.android_webview.AwSettings";
const IS_JAVASCRIPT_ENABLED = "getJavaScriptEnabledLocked";

// getJavaScriptEnabled() needs a lock that setJavaScriptEnabled() holds while it waits for the main thread: called on that
// thread, it would block both forever. The getter behind it only reads the field.
export class WebSettingsDecoder extends JavaDecoder {
  static override readonly types = ["android.webkit.WebSettings"];
  override readonly returnsEventValue = true;
  private readonly publicSettings: CallDecoder;
  private readonly awSettings: Member<any> | undefined;
  private getter: Member<any> | undefined;

  constructor(context: DecoderContext<any>) {
    super(context);
    this.publicSettings = new CallDecoder({ ...context, options: { call: PUBLIC_GETTERS } });
    this.awSettings = javaFields(context.type).find(({ type }) => type === AW_SETTINGS);
  }

  decode(webSettings: Java.Wrapper, settings: DecodeSettings): unknown {
    const publicSettings = this.publicSettings.decode(webSettings, settings);
    // A text if a limit is reached.
    if (!this.awSettings || typeof publicSettings === "string") return publicSettings;
    const javaScriptEnabled = this.isJavaScriptEnabled(this.awSettings.read(handleOf(webSettings)));
    return javaScriptEnabled === undefined ? publicSettings : { javaScriptEnabled, ...(publicSettings as object) };
  }

  private isJavaScriptEnabled(awSettings: NativePointer): unknown {
    if (awSettings.isNull()) return undefined;
    if (!this.getter) {
      // Only the class loader of WebView has the class.
      useClassOf(borrowAs(awSettings, useJavaClass(JAVA_OBJECT)), AW_SETTINGS);
      this.getter = javaMethods(AW_SETTINGS).find(({ name }) => name === IS_JAVASCRIPT_ENABLED);
    }
    return this.getter?.read(awSettings);
  }
}
