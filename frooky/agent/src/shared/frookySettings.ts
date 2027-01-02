/**
 * Settings that control how a hook captures events.
 *
 * @public
 */
export interface HookSettings {
  /**
   * Maximum number of frames captured per stack trace, a whole number. Default: `5`.
   *
   * @minimum 0
   * @asType integer
   */
  maxStackFrames: number;

  /**
   * Whether to capture native (C/C++) stack frames. Default: `false`.
   */
  nativeStackTrace: boolean;

  /**
   * Whether to capture the Java stack frames that led to the call. Android only. Default: `false`.
   */
  javaStackTrace: boolean;

  /**
   * Only captures the call if it comes from a certain place: `{ startsWith: com.myapp. }`, `{ equals: libapp.so }`,
   * `{ contains: MastgTest }` or `{ matches: "^lib(app|crypto)\\.so$" }`, or the opposite with `{ not: { equals: libapp.so } }`.
   * Java hooks compare the methods on the Java stack as `<class>.<method>`, where one match is enough, e.g.
   * `com.myapp.Api.Client.send` or `com.myapp.Api.$init`. Native, Objective-C and Swift hooks compare the name of the
   * module that called the function or method directly, e.g. `libapp.so` or `MyApp`. `null` is no filter, e.g. to remove
   * an inherited one. Default: `null`.
   */
  callerFilter: CallerFilter | null;

  /**
   * Whether native hooks are installed before `targetReady`, the point in a spawned app's startup at which the app's
   * own code is loaded and about to run. By default they wait for it, as hooks can deadlock the runtime while it
   * starts. When `true`, they are installed at spawn, or while the linker loads their module, before its constructors
   * and `JNI_OnLoad` run, e.g. to observe anti-tampering checks. Give high-frequency libc functions a `callerFilter`.
   * Only matters when spawning (`-f`) an Android app; on iOS, every hook is installed right away. Default: `false`.
   */
  installEarly: boolean;
}

/**
 * Limits of what is decoded, which the file, a hook collection, a hook, a parameter and a return value can set. Each
 * level passes them on to the levels inside it, which can override them.
 *
 * @public
 */
export interface DecodingLimits {
  /**
   * Maximum number of nested levels decoded, a whole number up to `50`. Default: `10`.
   *
   * @minimum 1
   * @asType integer
   */
  maxDepth: number;

  /**
   * Maximum number of elements decoded per array, list or map. A whole number up to `20000`. Default: `100`.
   *
   * @minimum 1
   * @asType integer
   */
  maxItems: number;

  /**
   * Maximum number of characters decoded per text, or bytes per buffer or `char *`, also for each text or buffer in a
   * list or map. A whole number up to `67108864` (64 MB). Default: `1000`.
   *
   * @minimum 1
   * @asType integer
   */
  maxLength: number;

  /**
   * Maximum number of bytes that frooky reads of one value for a decoder that needs all of them, e.g. `sha256`. A value
   * with more is shown as without the decoder, with a warning. A whole number up to `268435456` (256 MB). Default:
   * `1048576` (1 MB).
   *
   * @minimum 1
   * @asType integer
   */
  maxBytesRead: number;
}

/**
 * Decoder settings that the file, a hook collection and a hook can set. Each level passes them on to the levels inside
 * it, which can override them.
 *
 * @public
 */
export interface BaseDecoderSettings extends DecodingLimits {
  /**
   * How byte buffers (`byte[]`, `ByteBuffer`, `Foundation.Data`, `NSData`, and native byte buffers with a `slice`) are
   * decoded: `"auto"` decodes printable UTF-8 text as a string and falls back to `"0x..."` hex, `"hex"` always decodes
   * as hex, and `"string"` always decodes as text (UTF-8, or ASCII with `.` for non-printable bytes). The `decoder` of
   * a parameter or return value wins over it. Default: `"auto"`.
   */
  byteFormat: ByteFormat;

  /**
   * Adds the `objectId` to a parameter or return value that is an object, next to its `value`: the same one as in the
   * events about this object. Not for the objects in a list, a map or a field, which need the setting themselves.
   * Default: `false`.
   */
  objectId: boolean;
}

/**
 * Settings that control how a parameter or return value is decoded: the inherited `BaseDecoderSettings` and what
 * only a single parameter or return value can have.
 */
export interface DecoderSettings extends BaseDecoderSettings {
  // Unlike the inherited limits, these win over those of the type of the value in `types`.
  ownLimits?: Partial<BaseDecoderSettings>;
  decoder?: DecoderChoice;
  slice?: Slice;
  argFilter?: ArgFilter;
  returnFilter?: ArgFilter;
  // `null` is a value that `set` can write, so only `undefined` means that the value isn't changed.
  set?: SetValue;
}

/**
 * Bytes that `set` writes, as a hex or Base64 string, e.g. `{ hex: "00ff" }` or `{ base64: "AAEC" }`.
 *
 * @public
 */
export type SetBytes = { hex: string } | { base64: string };

/**
 * A value that `set` writes: a number, a string, a boolean, `null`, bytes, a list, or the fields of a map.
 *
 * @public
 */
export type SetValue = number | string | boolean | null | SetBytes | SetValue[] | { [field: string]: SetValue };

/**
 * The names of the values of an integer, e.g. `{ AF_INET: 2, AF_INET6: 10 }`.
 *
 * @minProperties 1
 * @public
 */
export type ConstantValues = Record<string, number>;

/**
 * The name of a constant of a Java class, or a pattern in which `*` matches any characters, e.g. `*_MODE`.
 *
 * @pattern ^[A-Za-z0-9_$*]+$
 * @public
 */
export type ConstantName = string;

/**
 * Java hooks: the constants of a class, i.e. its `static final` fields, which name the values of an integer.
 *
 * @minProperties 1
 * @public
 */
export interface JavaClassConstants {
  /**
   * The class with the constants, e.g. `javax.crypto.Cipher` or `android.os.Build.VERSION_CODES`. Only the constants of
   * the type of the value are used. Default: the hooked class.
   *
   * @pattern ^[^\s./;\[\]<>():,\x00-\x1f\x7f-\x9f]+(\.[^\s./;\[\]<>():,\x00-\x1f\x7f-\x9f]+)*$
   */
  class?: string;

  /**
   * The constants to use: a name, a pattern in which `*` matches any characters, e.g. `*_MODE`, or a list of them, e.g.
   * `["GET_*S", GET_META_DATA]`, which uses each constant that at least one entry matches. A value that several of them
   * have stays a number. Default: all constants of the class.
   *
   * @minItems 1
   */
  names?: ConstantName | ConstantName[];
}

/**
 * iOS: a C enum or option set of Apple's, which names the values of an integer. The agent never gets it: the host,
 * or the build of an agent with its hook files, replaces it by the constants of the enum.
 *
 * @public
 */
export interface SdkEnum {
  /**
   * The name in C, e.g. `LAPolicy` or `NSDataWritingOptions`, or in Swift, e.g. `URLRequest.CachePolicy`.
   *
   * @pattern ^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$
   */
  enum: string;
}

/**
 * How byte buffers (`byte[]`, `ByteBuffer`, `Foundation.Data`, `NSData`, and native byte buffers with a `slice`) are
 * decoded: `"auto"` decodes printable UTF-8 text as a string and falls back to `"0x..."` hex, `"hex"` always decodes
 * as hex, and `"string"` always decodes as text (UTF-8, or ASCII with `.` for non-printable bytes).
 *
 * @public
 */
export type ByteFormat = "auto" | "hex" | "string";

/**
 * The name of a field or a getter, e.g. `token`, `mText` or `getName`, or a pattern for several of them, in which `*`
 * matches any characters, e.g. `is*`.
 *
 * @pattern ^[^\s/;\[\]<>():,\x00-\x1f\x7f-\x9f]+$
 * @public
 */
export type MemberName = string;

/**
 * The name that a field or the result of a method has in the event instead of its own, e.g. `admin` for `isAdmin`.
 *
 * @minLength 1
 * @public
 */
export type MemberLabel = string;

/**
 * The decoders that every kind of hook has, selected with `decoder:`. See docs/decoders/named-decoders.md.
 *
 * @public
 */
export type SharedDecoderName = "string" | "hex" | "sha256" | "constant" | "bitmask" | "fields" | "elements";

/**
 * Decoders of Java hooks, selected with `decoder:`. See docs/decoders/named-decoders.md and docs/decoders/java.md.
 *
 * @public
 */
export type JavaDecoderName = SharedDecoderName;

/**
 * The flags of system calls whose names and values frooky knows, for `bitmask`. See docs/decoders/named-decoders.md.
 *
 * @public
 */
export type NativeBitmaskPresetName = "openFlags" | "mmapProt" | "mmapFlags" | "dlopenFlags" | "socketType";

/**
 * The constants of system calls whose names and values frooky knows, for `constant`. See docs/decoders/named-decoders.md.
 *
 * @public
 */
export type NativeConstantsPresetName = "socketDomain";

/**
 * Decoders of native hooks, selected with `decoder:`. See docs/decoders/named-decoders.md and docs/decoders/native.md.
 *
 * @public
 */
export type NativeDecoderName = SharedDecoderName | "utf16" | "fd" | "nullTerminatedArray";

// What the tables of known functions and structs also name. In a hook file, the type of a pointer says that it is a socket
// address. `reference` only shows the address of a pointer.
export type TableDecoderName = "sockaddr" | "reference";

/**
 * Decoders of Objective-C hooks, selected with `decoder:`: those of native hooks, as a method also takes values of C, e.g.
 * `int` or `char *`. See docs/decoders/named-decoders.md and docs/decoders/objc.md.
 *
 * @public
 */
export type ObjcDecoderName = NativeDecoderName;

/**
 * Decoders of Swift hooks, selected with `decoder:`. See docs/decoders/named-decoders.md and docs/decoders/swift.md.
 *
 * @public
 */
export type SwiftDecoderName = SharedDecoderName;

/**
 * Name of a decoder of any platform. A hook accepts only the decoders of its kind.
 *
 * @public
 */
export type DecoderName = JavaDecoderName | NativeDecoderName;

// E.g. `hex`, `{ constant: { AF_INET: 2 } }` or `{ fields: [token] }`, as in a hook file.
export type DecoderChoice = string | object;

/**
 * The decoders without `constant` and `bitmask` by name alone, for values whose type in the hook file can't be an enum of
 * Apple's: those of native hooks, and the return values of Objective-C and Swift hooks, which name no type.
 */
export type WithoutBareConstants<TDecoder extends DecoderName> = Exclude<TDecoder, "constant" | "bitmask">;

/**
 * A number in a hook file. Beyond ±(2^53 - 1), JavaScript numbers aren't exact: write such a value as text, e.g.
 * `equals: "9223372036854775807"`.
 *
 * @minimum -9007199254740991
 * @maximum 9007199254740991
 * @public
 */
export type ExactNumber = number;

/**
 * The value is this text, number or boolean.
 *
 * @public
 */
export interface EqualsCondition {
  /** The whole value, e.g. `7` or `"AES/ECB/PKCS5Padding"`. Quote a whole number beyond 2^53. */
  equals: string | ExactNumber | boolean;
}

/**
 * The value is a number from `min` to `max`. Either can be left out.
 *
 * @minProperties 1
 * @public
 */
export interface RangeCondition {
  /** The smallest number that matches. */
  min?: ExactNumber;

  /** The largest number that matches. */
  max?: ExactNumber;
}

/**
 * The value starts with this text.
 *
 * @public
 */
export interface StartsWithCondition {
  /**
   * The text the value starts with, case-sensitive.
   *
   * @minLength 1
   */
  startsWith: string;
}

/**
 * The value contains this text.
 *
 * @public
 */
export interface ContainsCondition {
  /**
   * The text to look for, case-sensitive.
   *
   * @minLength 1
   */
  contains: string;
}

/**
 * The value matches this regular expression.
 *
 * @public
 */
export interface MatchesCondition {
  /**
   * A JavaScript regular expression, which matches anywhere in the value unless it uses `^` and `$`.
   *
   * @minLength 1
   */
  matches: string;
}

/**
 * The value is an object or a map whose named fields each match their filter.
 *
 * @public
 */
export interface FieldsCondition {
  /**
   * The fields to check, each with its own filter, e.g. `{ forMainFrame: { equals: true } }`. Every named field must
   * exist and match.
   *
   * @minProperties 1
   */
  fields: Record<string, ArgFilter>;
}

/**
 * One condition on the decoded value of an argument or a return value.
 *
 * @public
 */
export type ArgFilterCondition = EqualsCondition | RangeCondition | StartsWithCondition | ContainsCondition | MatchesCondition | FieldsCondition;

/**
 * The opposite of a condition.
 *
 * @public
 */
export interface NotCondition<TCondition> {
  /** Records the calls that this condition wouldn't record. */
  not: TCondition;
}

/**
 * Which values of an argument or a return value are recorded: one condition, or `not` with one condition.
 *
 * @public
 */
export type ArgFilter = ArgFilterCondition | NotCondition<ArgFilterCondition>;

/**
 * The caller has this name.
 *
 * @public
 */
export interface CallerEqualsCondition {
  /**
   * The whole name of a module, e.g. `libapp.so`, or of a Java method, e.g. `com.myapp.Api.send`.
   *
   * @minLength 1
   */
  equals: string;
}

/**
 * One condition on the name of a caller.
 *
 * @public
 */
export type CallerFilterCondition = CallerEqualsCondition | StartsWithCondition | ContainsCondition | MatchesCondition;

/**
 * Whose calls are recorded: one condition, or `not` with one condition.
 *
 * @public
 */
export type CallerFilter = CallerFilterCondition | NotCondition<CallerFilterCondition>;

/**
 * The name of another parameter as `length` or `offset` of a `slice`, or `$ret` for the return value (only for a
 * parameter with `direction: out`).
 *
 * @pattern ^(\$ret|[A-Za-z_$][A-Za-z0-9_$]*)$
 * @public
 */
export type DecoderArgName = string;

/**
 * A fixed number of elements as `length` or `offset` of a `slice`: a whole number, not negative.
 *
 * @minimum 0
 * @maximum 9007199254740991
 * @asType integer
 * @public
 */
export type DecoderArgCount = number;

/**
 * The value of `length` or `offset` of a `slice`: the name of another parameter, `$ret` for the return value (only for a
 * parameter
 * with `direction: out`), or a number.
 *
 * @public
 */
export type DecoderArgValue = DecoderArgName | DecoderArgCount;

/**
 * The part of an array, a buffer or a string that holds the data. Its values come from the call, while `maxLength` and
 * `maxItems` limit the output. At least one of the two is needed.
 *
 * @minProperties 1
 * @public
 */
export interface Slice {
  /**
   * How many elements the data has, e.g. bytes of a buffer or elements of an array: the name of another parameter, `$ret`
   * for the return value (only with `direction: out`), or a number. Default: up to the end of a Java array, of a C array
   * such as `int[4]` or of a NUL-terminated string, else one element. If the caller of a native function passes a negative
   * length for a text, it is read up to its terminator.
   */
  length?: DecoderArgValue;

  /**
   * How many elements to skip before the data, e.g. where it starts in a Java `byte[]`: the name of another parameter,
   * `$ret` for the return value (only with `direction: out`), or a number. Default: `0`.
   */
  offset?: DecoderArgValue;
}

export interface FrookySettings {
  hookSettings: HookSettings;
  decoderSettings: BaseDecoderSettings;
}
