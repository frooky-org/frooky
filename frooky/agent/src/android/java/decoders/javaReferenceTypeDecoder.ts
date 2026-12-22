import Java from "frida-java-bridge";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import type { Decodable } from "../../../shared/decoders/decodable";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import { logger } from "../../../shared/logger";
import { logTypeName, logTypeNames } from "../../../shared/logTypeName";
import { JavaClipDataDecoder } from "./javaClipDataDecoder";
import { JavaClipDataItemDecoder } from "./javaClipDataItemDecoder";
import { JavaContentValuesDecoder } from "./javaContentValuesDecoder";
import { JavaIntentDecoder } from "./javaIntentDecoder";
import { JavaBundleDecoder } from "./javaBundleDecoder";
import { JavaPackageSignatureDecoder } from "./javaPackageSignatureDecoder";
import { JavaCryptoObjectDecoder } from "./javaCryptoObjectDecoder";
import { JavaLocationDecoder } from "./javaLocationDecoder";
import { JavaWebResourceRequestDecoder } from "./javaWebResourceRequestDecoder";
import { JavaAndroidXCryptoObjectDecoder } from "./javaAndroidXCryptoObjectDecoder";
import { JavaEnumDecoder } from "./javaEnumDecoder";
import { JavaIterableDecoder } from "./javaIterableDecoder";
import { JavaByteBufferDecoder } from "./javaByteBufferDecoder";
import { JavaCertificateDecoder } from "./javaCertificateDecoder";
import { JavaX509CertificateDecoder } from "./javaX509CertificateDecoder";
import { JavaKeyDecoder } from "./javaKeyDecoder";
import { JavaMessageDigestDecoder } from "./javaMessageDigestDecoder";
import { JavaSignatureDecoder } from "./javaSignatureDecoder";
import { JavaSpecDecoder } from "./javaSpecDecoder";
import { JavaMapDecoder } from "./javaMapDecoder";
import { JavaMapEntryDecoder } from "./javaMapEntryDecoder";
import { JavaCipherDecoder } from "./javaCipherDecoder";
import { JavaMacDecoder } from "./javaMacDecoder";
import type { DecoderConstructor } from "./javaDecoderResolver";
import { JavaDecoderResolver } from "./javaDecoderResolver";
import { JavaGetterDecoder } from "./javaGetterDecoder";
import { JavaStringDecoder } from "./javaStringDecoder";
import { RuntimeClassName } from "../jni";
import { wrapReference } from "./javaReferences";
import { objectHandle, useJavaClass } from "./javaValues";

export type ClassDecoderRegistry = Record<string, DecoderConstructor>;

// Ordered: when a class implements several unrelated interfaces with a decoder, the earlier entry wins.
export type InterfaceDecoderRegistry = [string, DecoderConstructor][];

// Only add a class whose getters just return its state (no I/O, binder call or lazy initialization), don't lead to large or
// cyclic object graphs, and whose toString() says nothing about the value.
export const GETTER_DECODED_CLASSES = [
  "android.app.job.JobParameters",
  "android.content.pm.InstallSourceInfo",
  "android.content.pm.SigningInfo",
  "android.database.sqlite.SQLiteDatabase$OpenParams",
  "android.hardware.biometrics.BiometricPrompt",
  "android.hardware.biometrics.BiometricPrompt$AuthenticationResult",
  "android.hardware.fingerprint.FingerprintManager$AuthenticationResult",
  "android.hardware.fingerprint.FingerprintManager$CryptoObject",
  "android.media.MediaDrm$KeyRequest",
  "android.media.MediaDrm$KeyStatus",
  "android.media.MediaDrm$ProvisionRequest",
  "android.net.http.SslCertificate$DName",
  "android.security.keystore.KeyGenParameterSpec",
  "android.security.keystore.KeyInfo",
  "android.security.keystore.KeyProtection",
  "android.security.keystore.WrappedKeyEntry",
  "android.telephony.SmsMessage",
  "android.webkit.ClientCertRequest",
  "android.webkit.PermissionRequest",
  "android.webkit.WebChromeClient$FileChooserParams",
  "android.webkit.WebMessage",
  "android.webkit.WebResourceError",
  "android.webkit.WebResourceResponse",
  "android.webkit.WebView$HitTestResult",
  "androidx.biometric.BiometricPrompt$AuthenticationResult",
  "androidx.biometric.BiometricPrompt$PromptInfo",
  "java.security.KeyPair",
  "javax.net.ssl.SSLParameters",
];

// Reflects the listed class, so that getters which only a subclass (e.g. of the app) declares aren't called.
function getterDecoderOf(className: string): DecoderConstructor {
  return class extends JavaGetterDecoder {
    constructor(decodable: Decodable) {
      super(decodable, { prefixes: ["get", "is"], inherited: true, className });
    }
  };
}

let classDecoderRegistry: ClassDecoderRegistry | undefined;
function getClassDecoderRegistry(): ClassDecoderRegistry {
  return (classDecoderRegistry ??= {
    ...Object.fromEntries(GETTER_DECODED_CLASSES.map((className) => [className, getterDecoderOf(className)])),
    "android.content.ClipData": JavaClipDataDecoder,
    "android.content.ClipData$Item": JavaClipDataItemDecoder,
    "android.os.BaseBundle": JavaBundleDecoder,
    "android.content.ContentValues": JavaContentValuesDecoder,
    "android.content.Intent": JavaIntentDecoder,
    "android.content.pm.Signature": JavaPackageSignatureDecoder,
    "android.hardware.biometrics.BiometricPrompt$CryptoObject": JavaCryptoObjectDecoder,
    "android.location.Location": JavaLocationDecoder,
    "androidx.biometric.BiometricPrompt$CryptoObject": JavaAndroidXCryptoObjectDecoder,
    "java.lang.Enum": JavaEnumDecoder,
    "java.nio.ByteBuffer": JavaByteBufferDecoder,
    "java.security.cert.Certificate": JavaCertificateDecoder,
    "java.security.cert.X509Certificate": JavaX509CertificateDecoder,
    "java.security.MessageDigest": JavaMessageDigestDecoder,
    "java.security.Signature": JavaSignatureDecoder,
    "javax.crypto.Cipher": JavaCipherDecoder,
    "javax.crypto.Mac": JavaMacDecoder,
  });
}

let interfaceDecoderRegistry: InterfaceDecoderRegistry | undefined;
function getInterfaceDecoderRegistry(): InterfaceDecoderRegistry {
  return (interfaceDecoderRegistry ??= [
    // SecretKeySpec implements both Key and KeySpec; decode it as Key.
    ["java.security.Key", JavaKeyDecoder],
    ["java.security.spec.KeySpec", JavaSpecDecoder],
    ["java.security.spec.AlgorithmParameterSpec", JavaSpecDecoder],
    ["android.webkit.WebResourceRequest", JavaWebResourceRequestDecoder],
    ["java.util.Map", JavaMapDecoder],
    ["java.util.Map$Entry", JavaMapEntryDecoder],
    ["java.lang.Iterable", JavaIterableDecoder],
    // Prefer CharSequence over other interfaces when a class implements both.
    ["java.lang.CharSequence", JavaStringDecoder],
  ]);
}

// Counts the registrations, as every decoder of a reference type keeps the decoders it has resolved.
let registryGeneration = 0;

function forgetResolvedDecoders(): void {
  resolvedDecoderCache.clear();
  registryGeneration++;
}

// Also decodes the subclasses of the class.
export function registerJavaClassDecoder(className: string, decoderClass: DecoderConstructor): void {
  getClassDecoderRegistry()[className] = decoderClass;
  forgetResolvedDecoders();
}

// Comes before the interfaces registered so far, so it wins over an unrelated one that a class also implements.
export function registerJavaInterfaceDecoder(interfaceName: string, decoderClass: DecoderConstructor): void {
  const registry = getInterfaceDecoderRegistry();
  const existing = registry.findIndex(([name]) => name === interfaceName);
  if (existing !== -1) registry.splice(existing, 1);
  registry.unshift([interfaceName, decoderClass]);
  forgetResolvedDecoders();
}

const resolvedDecoderCache = new Map<string, DecoderConstructor>();

export interface DecoderResolution {
  decoderClass: DecoderConstructor;
  reason: string;
  ambiguousWith?: string[];
}

const interfaceClassCache = new Map<string, Java.Wrapper | null>();
function getInterfaceClass(name: string): Java.Wrapper | null {
  let javaClass = interfaceClassCache.get(name);
  if (javaClass === undefined) {
    try {
      javaClass = useJavaClass(name).class;
    } catch (e) {
      logger.warn(`Interface ${logTypeName(name)} of the decoder registry is not available: ${e}`);
      javaClass = null;
    }
    interfaceClassCache.set(name, javaClass);
  }
  return javaClass;
}

function resolveClassDecoder(runtimeClass: Java.Wrapper, registry: ClassDecoderRegistry): DecoderResolution | null {
  const runtimeClassName: string = runtimeClass.getName();
  for (let javaClass: Java.Wrapper | null = runtimeClass; javaClass !== null; javaClass = javaClass.getSuperclass()) {
    const className: string = javaClass.getName();
    const decoderClass = registry[className];
    if (decoderClass) {
      const reason =
        className === runtimeClassName ? `class decoder for ${logTypeName(className)}` : `class decoder for superclass ${logTypeName(className)}`;
      return { decoderClass, reason };
    }
  }
  return null;
}

function resolveInterfaceDecoder(runtimeClass: Java.Wrapper, registry: InterfaceDecoderRegistry): DecoderResolution | null {
  const implemented = registry
    .map(([name, decoderClass]) => ({ name, decoderClass, javaClass: getInterfaceClass(name) }))
    .filter(({ javaClass }) => javaClass !== null && javaClass.isAssignableFrom(runtimeClass));

  const mostSpecific = implemented.filter(
    (candidate) => !implemented.some((other) => other !== candidate && candidate.javaClass!.isAssignableFrom(other.javaClass)),
  );
  if (mostSpecific.length === 0) return null;

  const [chosen, ...others] = mostSpecific;
  return {
    decoderClass: chosen.decoderClass,
    reason: `interface decoder for ${logTypeName(chosen.name)}`,
    ambiguousWith: others.length > 0 ? others.map(({ name }) => name) : undefined,
  };
}

export function resolveDecoderClass(
  runtimeClass: Java.Wrapper,
  classRegistry: ClassDecoderRegistry = getClassDecoderRegistry(),
  interfaceRegistry: InterfaceDecoderRegistry = getInterfaceDecoderRegistry(),
): DecoderResolution {
  return (
    resolveClassDecoder(runtimeClass, classRegistry) ??
    resolveInterfaceDecoder(runtimeClass, interfaceRegistry) ??
      // Not JavaGetterDecoder: getters on reflective types (Class/Method/Field) reference each other endlessly.
      { decoderClass: JavaStringDecoder, reason: "toString(), no decoder registered" }
  );
}

export class JavaReferenceTypeDecoder extends Decoder<Java.Wrapper> {
  readonly decoderName = "JavaReferenceTypeDecoder";
  override readonly description =
    "Picks the decoder for an object by its runtime class: a class decoder of the class or a superclass, the decoder of its most specific interface, otherwise its `toString()`.";

  private readonly decoders = new Map<string, Decoder<Java.Wrapper>>();
  private generation = registryGeneration;
  private readonly runtimeClassName = new RuntimeClassName();

  decode(value: Java.Wrapper): DecodedValue {
    if (value == null) {
      return {
        type: this.type,
        name: this.name,
        value: null,
      };
    }

    const handle = objectHandle(value);
    const runtimeClass = handle
      ? this.runtimeClassName.of(handle)
      : (value.$className ?? String(Java.cast(value, useJavaClass("java.lang.Object")).getClass().getName()));
    if (this.generation !== registryGeneration) {
      this.decoders.clear();
      this.generation = registryGeneration;
    }
    const decoder = this.decoders.get(runtimeClass) ?? this.createDecoder(value, runtimeClass);
    const decoded = decoder.decode(handle && runtimeClass.startsWith("[") ? wrapReference(handle, runtimeClass) : value);
    return {
      type: this.type,
      name: this.name,
      value: runtimeClass === this.type ? decoded.value : decoded,
    };
  }

  private createDecoder(value: Java.Wrapper, runtimeClass: string): Decoder<Java.Wrapper> {
    if (runtimeClass.startsWith("[")) {
      const decoder = JavaDecoderResolver.resolveDecoder({
        type: runtimeClass,
        settings: { ...this.settings, decoder: undefined, decoderOptions: undefined },
      });
      this.decoders.set(runtimeClass, decoder);
      return decoder;
    }
    let decoderClass = resolvedDecoderCache.get(runtimeClass);
    let resolution: DecoderResolution | undefined;
    if (decoderClass) {
      if (logger.isEnabled("debug")) logger.debug(`Decoder cache hit: ${logTypeName(runtimeClass)}`);
    } else {
      if (logger.isEnabled("debug")) logger.debug(`Decoder cache miss: ${logTypeName(runtimeClass)}`);
      // getClass() returns the runtime class, whereas .class is the wrapper's static type; cast to Object because
      // interface wrappers have no getClass().
      resolution = resolveDecoderClass(Java.cast(value, useJavaClass("java.lang.Object")).getClass());
      decoderClass = resolution.decoderClass;
      resolvedDecoderCache.set(runtimeClass, decoderClass);
    }

    const decoder = new decoderClass({
      type: runtimeClass,
      settings: this.settings,
    });
    this.decoders.set(runtimeClass, decoder);

    if (resolution) {
      const type = logTypeName(this.type);
      const types = runtimeClass === this.type ? type : `${type} (runtime class ${logTypeName(runtimeClass)})`;
      logger.info(`Decoder for ${types}: ${decoder.decoderName} (${resolution.reason})`);
      if (resolution.ambiguousWith) {
        logger.warn(
          `${logTypeName(runtimeClass)} also implements ${logTypeNames(resolution.ambiguousWith)}, using ${decoder.decoderName}. Set \`decoder:\` to choose another decoder.`,
        );
      }
    }
    return decoder;
  }
}
