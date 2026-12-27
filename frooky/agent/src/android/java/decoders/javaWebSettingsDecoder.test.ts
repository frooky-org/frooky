import Java from "frida-java-bridge";
import { MAX_DEPTH_MARKER } from "../../../shared/decoders/framework/expansionLimit";
import { DEFAULT_BASE_DECODER_SETTINGS } from "../../../shared/defaultValues";
import type { DecoderSettings } from "../../../shared/frookySettings";
import { sleepMilliseconds } from "../../../shared/utils";
import { JavaDecoderResolver } from "./framework/javaDecoderResolver";

const DEFAULTS = {
  allowContentAccess: true,
  allowFileAccess: false,
  allowFileAccessFromFileURLs: false,
  allowUniversalAccessFromFileURLs: false,
  mixedContentMode: "MIXED_CONTENT_NEVER_ALLOW",
  safeBrowsingEnabled: true,
};

function onMainThread<T>(run: () => T): Promise<T> {
  return new Promise((resolve, reject) =>
    Java.scheduleOnMainThread(() => {
      try {
        resolve(run());
      } catch (e) {
        reject(e);
      }
    }),
  );
}

// Of an app whose WebView is on the main thread, as each has to be.
const newSettings = (): Promise<Java.Wrapper> =>
  onMainThread(() => {
    const context = Java.use("android.app.ActivityThread").currentApplication();
    return Java.retain(Java.use("android.webkit.WebView").$new(context).getSettings());
  });

const decode = (settings: Java.Wrapper, decoderSettings: Partial<DecoderSettings> = {}): any =>
  new JavaDecoderResolver({ type: "android.webkit.WebSettings", settings: { ...DEFAULT_BASE_DECODER_SETTINGS, ...decoderSettings } })
    .resolveDecoder()
    .decode(settings).value;

describe("decoding WebSettings", () => {
  it("shows what a page may do, by the class of WebView that has the settings", async () => {
    const settings = await newSettings();
    const { type, value } = decode(settings);
    expect(type).toMatch(/^com\.android\.webview\.chromium\./);
    expect(value).toEqual({ javaScriptEnabled: false, ...DEFAULTS });

    await onMainThread(() => {
      settings.setJavaScriptEnabled(true);
      settings.setAllowFileAccess(true);
      settings.setAllowContentAccess(false);
      settings.setMixedContentMode(0);
      settings.setSafeBrowsingEnabled(false);
    });
    expect(decode(settings).value).toEqual({
      ...DEFAULTS,
      javaScriptEnabled: true,
      allowFileAccess: true,
      allowContentAccess: false,
      mixedContentMode: "MIXED_CONTENT_ALWAYS_ALLOW",
      safeBrowsingEnabled: false,
    });
    expect(decode(settings, { maxDepth: 0 }).value).toBe(MAX_DEPTH_MARKER);
  });

  it("doesn't block the main thread while another thread waits for it in setJavaScriptEnabled()", async () => {
    const settings = await newSettings();
    let decoded: any;
    const main = onMainThread(() => {
      // Until the other thread waits for this one.
      Java.use("java.lang.Thread").sleep(300);
      decoded = decode(settings);
    });
    const setter = new NativeCallback(
      () => {
        Java.perform(() => settings.setJavaScriptEnabled(true));
        return NULL;
      },
      "pointer",
      ["pointer"],
    );
    const pthreadCreate = new NativeFunction(Module.getGlobalExportByName("pthread_create"), "int", ["pointer", "pointer", "pointer", "pointer"]);
    await sleepMilliseconds(50);
    pthreadCreate(Memory.alloc(Process.pointerSize), NULL, setter, NULL);

    await Promise.race([main, sleepMilliseconds(3000)]);

    expect(decoded?.value).toEqual({ javaScriptEnabled: true, ...DEFAULTS });
    await onMainThread(() => undefined);
    // The thread runs the callback until it ends.
    await sleepMilliseconds(100);
    expect(settings.getJavaScriptEnabled()).toBe(true);
  });
});
