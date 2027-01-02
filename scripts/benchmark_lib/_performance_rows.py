"""The rows of the tables and charts of the performance pages in docs/, and the benchmark cases that they show."""

from __future__ import annotations

# By the label in the page. `¹` is a note below the chart.
Rows = dict[str, str]

# The charts of Hook Execution. Each row names the value that it adds, as other values take other times.
END_TO_END: dict[str, Rows] = {
    "Native hook": {
        "original function": "native end to end: not hooked",
        "+ call to hook (Frida) ¹": "native end to end: Frida alone",
        "+ record the call (frooky) ²": "native end to end: simple hook",
        "+ int argument": "native end to end: simple decoder",
        "+ struct sockaddr * argument": "native end to end: complex decoder",
        "+ int return value": "native end to end: return value",
        "+ inout buffer of 16 bytes": "native end to end: inout",
        "+ nativeStackTrace ³": "native end to end: nativeStackTrace",
        "+ javaStackTrace": "native end to end: javaStackTrace",
        "+ argFilter on the int": "native end to end: argFilter",
        "+ callerFilter ⁴": "native end to end: callerFilter",
        "+ set on the int": "native end to end: set",
    },
    "Java hook": {
        "original function": "java end to end: not hooked",
        "+ call to hook (Frida) ¹": "java end to end: Frida alone",
        "+ record the call (frooky)": "java end to end: simple hook",
        "+ int argument": "java end to end: simple decoder",
        "+ Intent argument": "java end to end: complex decoder",
        "+ int return value": "java end to end: return value",
        "+ inout byte[] of 16 bytes": "java end to end: inout",
        "+ javaStackTrace": "java end to end: javaStackTrace",
        "+ argFilter on the int": "java end to end: argFilter",
        "+ callerFilter": "java end to end: callerFilter",
        "+ set on the int": "java end to end: set",
    },
    "Objective-C hook": {
        "original function": "objc end to end: not hooked",
        "+ call to hook (Frida)": "objc end to end: Frida alone",
        "+ record the call (frooky)": "objc end to end: simple hook",
        "+ int argument": "objc end to end: simple decoder",
        "+ NSURLRequest argument": "objc end to end: complex decoder",
        "+ int return value": "objc end to end: return value",
        "+ inout buffer of 16 bytes": "objc end to end: inout",
        "+ nativeStackTrace": "objc end to end: nativeStackTrace",
        "+ argFilter on the int": "objc end to end: argFilter",
        "+ callerFilter": "objc end to end: callerFilter",
        "+ set on the int": "objc end to end: set",
    },
    "Swift hook (preview)": {
        "original function": "swift end to end: not hooked",
        "+ call to hook (Frida)": "swift end to end: Frida alone",
        "+ record the call (frooky) ¹": "swift end to end: simple hook",
        "+ Bool and Double arguments": "swift end to end: simple decoder",
        "+ String argument": "swift end to end: text decoder",
        "+ Double return value": "swift end to end: return value",
        "+ nativeStackTrace": "swift end to end: nativeStackTrace",
        "+ argFilter on the Bool": "swift end to end: argFilter",
        "+ callerFilter": "swift end to end: callerFilter",
    },
}


# The charts of Hook Installation: one run that hooks 10 functions or methods in each of 10 libraries, classes or types. `benchmark.py tables` calculates the
# steps of each row from these cases, see `installation_steps()`.
INSTALLATION_CASES = {
    "Native hooks": ("native: 1 function", "native: 10 functions of 10 libraries", "native: 100 functions of 10 libraries"),
    "Java hooks": ("java: 1 method", "java: 10 methods of 10 classes", "java: 100 methods of 10 classes"),
    "Objective-C hooks": ("objc: 1 method", "objc: 10 methods of 10 classes", "objc: 100 methods of 10 classes"),
    "Swift (preview) hooks": ("swift: 1 method", "swift: 10 methods of 10 types", "swift: 100 methods of 10 types"),
}
INSTALLATION_STEPS: dict[str, dict[str, tuple[str, ...]]] = {
    "Native hooks": {
        "prepare for exceptions ¹": ("exceptions",),
        "+ find 10 libraries": ("before finding", "places"),
        "+ find 100 functions": ("members",),
        "+ look up types of 300 values": ("new types", "known types"),
        "+ prepare 100 hooks (frooky)": ("prepare",),
        "+ install 100 hooks (Frida) ²": ("attach",),
    },
    "Java hooks": {
        "find 10 classes": ("before finding", "places"),
        "+ find 100 methods": ("members",),
        "+ look up types of 189 values": ("new types", "known types"),
        "+ prepare first hook (frooky)": ("first prepare",),
        "+ install first hook (Frida) ¹": ("first attach",),
        "+ prepare 101 hooks (frooky) ²": ("other prepare",),
        "+ install 101 hooks (Frida)": ("other attach",),
    },
    "Objective-C hooks": {
        "search subclasses of NSURL ¹": ("before finding",),
        "+ find 10 classes": ("places",),
        "+ find 100 methods": ("members",),
        "+ look up types of 261 values": ("new types", "known types"),
        "+ prepare 156 hooks (frooky) ²": ("prepare",),
        "+ install 156 hooks (Frida) ³": ("attach",),
    },
    "Swift (preview) hooks": {
        "read all function names": ("before finding",),
        "+ search functions of 10 types ¹": ("places",),
        "+ find 100 methods": ("members",),
        "+ look up types of 218 values": ("new types", "known types"),
        "+ prepare 118 hooks (frooky) ²": ("prepare",),
        "+ install 118 hooks (Frida)": ("attach",),
    },
}
INSTALLATION: dict[str, Rows] = {title: {row: f"{title}: {row}" for row in rows} for title, rows in INSTALLATION_STEPS.items()}
WILDCARDS: Rows = {
    "Native: `EVP_Digest*` in `libcrypto.so`": "native: EVP_Digest* of libcrypto.so",
    "Native: `SSL_write` in `lib*.so`": "native: SSL_write of lib*.so",
    "Java: `toString` in `java.security.*`": "java: 1 method in java.security.*",
    "Native: `CC_SHA*` in `libcommonCrypto.dylib`": "native: CC_SHA* of libcommonCrypto.dylib",
    "Native: `CC_SHA256` in `lib*.dylib`": "native: 1 function in lib*.dylib",
    "Objective-C: `-description` in `NSURL*`": "objc: 1 method in NSURL*",
    "Swift: `hash(into:)` in `Foundation.URL*`": "swift: 1 method in Foundation.URL*",
}

SHORT_TEXTS = ("native: hook with a string of 16 bytes", "java: hook with a string of 16 characters", "objc: hook with an NSString", "swift: hook with a String")
LANGUAGES = {"native": "Native", "java": "Java", "objc": "Objective-C", "swift": "Swift (preview)"}
DROPPED_CALLS: Rows = {
    label: case
    for (kind, language), recorded in zip(LANGUAGES.items(), SHORT_TEXTS, strict=True)
    for note in (" ¹" if kind == "java" else "",)
    for label, case in (
        (f"{language}: recorded", recorded),
        (f"{language}: dropped by an `argFilter`{note}", f"{kind}: argFilter drops"),
        (f"{language}: dropped by a `callerFilter`", f"{kind}: callerFilter drops"),
        # C functions have no objects.
        *([(f"{language}: dropped by the class of the object ²", f"{kind}: inherited method of another class drops")] if kind != "native" else []),
    )
}

# The table of docs/best-practices.md, with the times of one device: the cases before and after following a rule, by the example in the page.
EXAMPLE_DEVICE = "API 36 ARM64"
EXAMPLES: dict[str, tuple[str, str]] = {
    "A function of 1 µs: with a simple native hook, or without a hook": ("native end to end: simple hook", "native end to end: not hooked"),
    "Two arguments and the return value: Java hook, or native hook": ("java end to end: return value", "native end to end: return value"),
    "Native hook, a short text: recorded, or dropped by a `callerFilter`": ("native: hook with a string of 16 bytes", "native: callerFilter drops"),
    "Java hook, a short text: recorded, or dropped by a `callerFilter`": ("java: hook with a string of 16 characters", "java: callerFilter drops"),
    "Native hook: two parameters and the return value, or only an `int` parameter": ("native end to end: return value", "native end to end: simple decoder"),
    "Native hook: with an `inout` buffer of 16 bytes, or without the buffer": ("native end to end: inout", "native end to end: return value"),
    "Native hook: with `nativeStackTrace`, or without": ("native end to end: nativeStackTrace", "native end to end: inout"),
    "Java hook: a list with 100 texts, or one short text": ("java: hook with an ArrayList of 100 strings", "java: hook with a string of 16 characters"),
}

BANDWIDTH: Rows = {
    "Small events: an `int`": "native: hook with an int, 1 thread",
    "Large events: a text of 1,000 characters": "native: hook with a string of 1000 bytes, 1 thread",
    "Small events from a busy target: 4 threads": "native: hook with an int, 4 threads",
}
