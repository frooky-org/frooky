import type { DecoderFactory, ValueSettings } from "../../../shared/decoders/decoderTypes";
import { byteBuffer } from "./javaByteBufferDecoder";
import { certificate } from "./javaCertificateDecoder";
import { cursor } from "./javaCursorDecoder";

const all = (classes: string[], settings: ValueSettings): Record<string, ValueSettings> =>
  Object.fromEntries(classes.map((name) => [name, settings]));

const isoDate: DecoderFactory = ({ content: { number } }) => number && ((value) => new Date(Number(number(value))).toISOString());

// The classes and interfaces of Android, Java and Kotlin for which the rules aren't good enough: a list or a map is shown by
// its elements, an object with a toString() of its own by this text, any other by its fields. An entry has the settings of
// `types` in a hook file. It also applies to the classes that extend or implement it, and the closest one wins. A getter must
// only return what the object holds, without I/O, a call of another process or a change of the object: read its source, or
// name the field instead.
export const JAVA_REGISTRY: { types: Readonly<Record<string, ValueSettings>>; decoders: Readonly<Record<string, DecoderFactory>> } = {
  types: {
    // Bytes of keys, IVs and salts can look like text.
    "java.security.Key": { decoder: { getters: ["getAlgorithm", "getFormat", "getEncoded"] }, byteFormat: "hex" },
    "java.security.spec.KeySpec": { decoder: "getters", byteFormat: "hex" },
    "java.security.spec.AlgorithmParameterSpec": { decoder: "getters", byteFormat: "hex" },
    "android.security.keystore.KeyGenParameterSpec": {
      decoder: {
        getters: [
          ["getPurposes", { decoder: { bitmask: { class: "android.security.keystore.KeyProperties", fields: "PURPOSE_*" } } }],
          "get*",
          "is*",
        ],
      },
      byteFormat: "hex",
    },
    // Fields, as getIV() and getProvider() choose the provider of a Cipher that isn't initialized, which breaks a later init().
    "javax.crypto.Cipher": {
      decoder: {
        fields: [
          ["transformation", "algorithm"],
          "initialized",
          ["opmode", { decoder: { constant: { UNINITIALIZED: 0, ENCRYPT_MODE: 1, DECRYPT_MODE: 2, WRAP_MODE: 3, UNWRAP_MODE: 4 } } }],
          ["provider", { decoder: { field: "name" } }],
          "spi",
        ],
      },
    },
    "javax.crypto.CipherSpi": {
      decoder: {
        getters: [
          ["engineGetIV", "iv"],
          ["engineGetBlockSize", "blockSize"],
        ],
      },
      byteFormat: "hex",
    },
    "javax.crypto.Mac": { decoder: { fields: ["algorithm", "initialized", ["provider", { decoder: { field: "name" } }], "spi"] } },
    "javax.crypto.MacSpi": { decoder: { getters: [["engineGetMacLength", "macLength"]] } },
    "java.security.MessageDigest": { decoder: { fields: ["algorithm", ["provider", { decoder: { field: "name" } }]] } },
    "java.security.Signature": {
      decoder: {
        fields: [
          "algorithm",
          ["state", { decoder: { constant: { UNINITIALIZED: 0, SIGN: 2, VERIFY: 3 } } }],
          ["provider", { decoder: { field: "name" } }],
        ],
      },
    },
    "java.security.Provider": { decoder: { field: "name" } },
    "java.security.cert.Certificate": { decoder: { getters: ["getType", "getPublicKey", ["getEncoded", "sha256", { decoder: "sha256" }]] } },
    "java.security.cert.X509Certificate": {
      decoder: {
        getters: [
          ["getSubjectX500Principal", "subject"],
          ["getIssuerX500Principal", "issuer"],
          ["getSerialNumber", { decoder: "hex" }],
          "getNotBefore",
          "getNotAfter",
          ["getSigAlgName", "signatureAlgorithm"],
          "getPublicKey",
          "getSubjectAlternativeNames",
          ["getEncoded", "sha256", { decoder: "sha256" }],
        ],
      },
    },
    "android.content.pm.Signature": { decoder: { getters: [["toByteArray", "certificate", { decoder: "certificate" }]] } },

    // Fields, as getExtras() marks the Bundle of the app as copied.
    "android.content.Intent": {
      decoder: {
        fields: [
          ["mAction", "action"],
          ["mData", "data"],
          ["mType", "type"],
          ["mExtras", "extras"],
          ["mFlags", "flags", { decoder: { bitmask: { class: "android.content.Intent", fields: "FLAG_*" } } }],
          ["mComponent", "component"],
          ["mPackage", "package"],
          ["mCategories", "categories"],
          ["mClipData", "clipData"],
          ["mSelector", "selector"],
          ["mIdentifier", "identifier"],
          ["mSourceBounds", "sourceBounds"],
        ],
      },
    },
    "android.content.ClipData": {
      decoder: {
        fields: [
          ["mClipDescription", "description"],
          ["mItems", "items"],
        ],
      },
    },
    "android.content.ClipDescription": {
      decoder: {
        fields: [
          ["mLabel", "label"],
          ["mMimeTypes", "mimeTypes"],
        ],
      },
    },
    "android.content.ClipData.Item": {
      decoder: {
        fields: [
          ["mText", "text"],
          ["mHtmlText", "htmlText"],
          ["mUri", "uri"],
          ["mIntent", "intent"],
        ],
      },
    },
    "android.location.Location": {
      decoder: {
        getters: [
          "getProvider",
          "getLatitude",
          "getLongitude",
          ["getTime", { decoder: { isoDate } }],
          "hasAccuracy",
          "getAccuracy",
          "hasAltitude",
          "getAltitude",
          "hasSpeed",
          "getSpeed",
          "hasBearing",
          "getBearing",
          ["isFromMockProvider", "mock"],
        ],
      },
    },
    "android.app.job.JobParameters": {
      decoder: {
        getters: [
          "getJobId",
          "getExtras",
          "getTransientExtras",
          "getClipData",
          "getTriggeredContentUris",
          "getTriggeredContentAuthorities",
          "isExpeditedJob",
          "isUserInitiatedJob",
          "isOverrideDeadlineExpired",
        ],
      },
    },
    // The field, as its getter for the id of the operation can choose a key of an IdentityCredential.
    "android.hardware.biometrics.CryptoObject": { decoder: { fields: [["mCrypto", "crypto"]] } },
    "android.telephony.SmsMessage": {
      decoder: {
        getters: [
          "getOriginatingAddress",
          "getServiceCenterAddress",
          "getMessageBody",
          "getMessageClass",
          ["getTimestampMillis", "timestamp", { decoder: { isoDate } }],
          "getProtocolIdentifier",
          "getStatus",
          ["getPdu", { decoder: "hex" }],
        ],
      },
    },
    "android.webkit.WebResourceRequest": { decoder: { getters: ["get*", "is*", "has*"] } },
    "android.app.SharedPreferencesImpl": {
      decoder: {
        fields: [
          ["mFile", "file"],
          ["mMap", "entries"],
        ],
      },
    },
    "android.app.SharedPreferencesImpl.EditorImpl": {
      decoder: {
        fields: [
          ["mModified", "modified"],
          ["mClear", "clear"],
        ],
      },
    },
    "java.net.URLConnection": { decoder: { fields: ["url"] } },
    "android.database.sqlite.SQLiteDatabase": { decoder: { fields: [["mConfigurationLocked", "path", { decoder: { field: "path" } }]] } },
    "android.database.sqlite.SQLiteProgram": {
      decoder: {
        fields: [
          ["mSql", "sql"],
          ["mBindArgs", "args"],
        ],
      },
    },
    "dalvik.system.BaseDexClassLoader": { decoder: { fields: [["pathList", { decoder: "string" }]] } },
    "java.util.Map.Entry": { decoder: { getters: ["getKey", "getValue"] } },
    "java.lang.Throwable": { decoder: { fields: [["detailMessage", "message"], "cause"] } },
    "java.lang.ref.Reference": { decoder: { getters: [["get", "referent"]] } },

    // These need code of their own.
    "android.database.sqlite.SQLiteCursor": { decoder: { cursor } },
    "java.nio.ByteBuffer": { decoder: { byteBuffer } },

    "org.json.JSONObject": { decoder: { field: "nameValuePairs" } },
    "org.json.JSONArray": { decoder: { field: "values" } },
    "java.util.TimeZone": { decoder: { field: "ID" } },
    // A read-only or synchronized view calls the collection that it wraps, which can be one of the app.
    ...all(["java.util.Collections.UnmodifiableCollection", "java.util.Collections.SynchronizedCollection"], { decoder: { field: "c" } }),
    ...all(["java.util.Collections.UnmodifiableMap", "java.util.Collections.SynchronizedMap"], { decoder: { field: "m" } }),
    // An Activity, a Service or an Application wraps the context of Android, whose getters run no code of the app.
    "android.content.ContextWrapper": { decoder: { field: "mBase" } },
    "android.app.ContextImpl": {
      decoder: {
        getters: ["getPackageName", "getUserId"],
        fields: [["mFlags", "flags", { decoder: { bitmask: { class: "android.content.Context", fields: "CONTEXT_*" } } }]],
      },
    },

    // What an app works with, not data.
    ...all(
      [
        "android.app.PendingIntent",
        "android.content.Context",
        "android.content.res.Resources",
        "android.os.Handler",
        "android.os.Looper",
        "android.transition.Transition",
        "android.transition.TransitionValues",
        "java.lang.ClassLoader",
        "java.util.concurrent.Executor",
        "kotlin.coroutines.Continuation",
      ],
      { decoder: "hashCode" },
    ),

    ...all(
      [
        "android.content.pm.InstallSourceInfo",
        "android.content.pm.SigningInfo",
        "android.database.sqlite.SQLiteDatabase.OpenParams",
        "android.hardware.biometrics.BiometricPrompt",
        "android.hardware.biometrics.BiometricPrompt.AuthenticationResult",
        "android.hardware.fingerprint.FingerprintManager.AuthenticationResult",
        "android.media.MediaDrm.KeyRequest",
        "android.media.MediaDrm.KeyStatus",
        "android.media.MediaDrm.ProvisionRequest",
        "android.net.http.SslCertificate.DName",
        "android.security.keystore.KeyInfo",
        "android.security.keystore.KeyProtection",
        "android.security.keystore.WrappedKeyEntry",
        "android.webkit.ClientCertRequest",
        "android.webkit.PermissionRequest",
        "android.webkit.WebChromeClient.FileChooserParams",
        "android.webkit.WebMessage",
        "android.webkit.WebResourceError",
        "android.webkit.WebResourceResponse",
        "android.webkit.WebView.HitTestResult",
        "java.security.KeyPair",
        "javax.net.ssl.SSLParameters",
      ],
      { decoder: "getters" },
    ),

    // Their text leaves out or hides what matters.
    ...all(
      [
        "android.app.Notification",
        "android.app.job.JobInfo",
        "android.content.pm.PackageInfo",
        "android.net.http.SslCertificate",
        "android.net.http.SslError",
        "android.nfc.NdefRecord",
        "android.os.Message",
        "android.os.ParcelFileDescriptor",
        "android.telephony.SubscriptionInfo",
        "java.net.HttpCookie",
        "java.net.NetworkInterface",
        "java.security.KeyStore.Entry",
        "java.security.cert.CertPath",
        "java.security.cert.CertPathParameters",
        "java.security.cert.CertPathValidatorResult",
        "java.security.cert.CertSelector",
        "java.security.cert.CertStoreParameters",
        "java.security.cert.TrustAnchor",
        "java.util.concurrent.CompletableFuture",
      ],
      { decoder: "fields" },
    ),
    "java.security.SecureRandom": { decoder: { fields: ["algorithm", ["provider", { decoder: { field: "name" } }]] } },
    // Their toString() changes the object or asks another process.
    ...all(["android.bluetooth.BluetoothDevice", "android.content.res.Configuration", "android.view.Display", "java.util.Spliterator"], {
      decoder: "fields",
    }),

    // Better than their elements or their fields.
    ...all(["android.content.pm.PackageItemInfo", "android.view.View", "java.lang.Class", "java.nio.file.Path"], { decoder: "string" }),
  },
  // Those that a hook file can name, e.g. `decoder: certificate` for a byte[] that holds a certificate.
  decoders: { certificate },
};
