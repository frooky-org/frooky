# Lists of Known C Functions, Structs and Constants

These files map the public C APIs of Android and iOS, and of a few third-party libraries, to frooky. With them, frooky decodes [known functions](../docs/known-functions.md) without a declaration in the hook file. This page explains where the information comes from, what the scripts do with it, and what a developer has to add.

The result for each function is its **frooky signature:** the types, the names of the parameters and what they mean. A developer writes the **mapping** that leads from the public specification to it, and a script adds the types:

```text
Public specification  int open(const char *path, int flags, ...);   and the text of its man page
Mapping               open: { params: [path, [flags, { decoder: { bitmask: openFlags } }]], returns: { decoder: fd, errno: true } }
frooky signature      open: { params: [["const char *", "path"], ["int", "flags", { decoder: { bitmask: "openFlags" } }]], returns: ["int", { decoder: "fd", errno: true }] }
```

<!-- TOC -->

- [The Process](#the-process)
- [The Sources](#the-sources)
- [Example: `open`](#example-open)
- [What to Write for Which Text](#what-to-write-for-which-text)
- [Which File](#which-file)
- [Add a Function](#add-a-function)
- [What the Scripts Can't Check](#what-the-scripts-cant-check)
- [Related Pages](#related-pages)

<!-- /TOC -->

## The Process

```text
1. PUBLIC SPECIFICATION         2. MAPPING                   3. FROOKY SIGNATURE

   header: types, values  ----------------- script --------->  types and values
   text:   the meaning    --->  *.yaml  --- script --------->  the meaning
                          (a developer)
```

- **A header is made for a compiler.** The scripts read it with the clang of the NDK or of Xcode, so nobody has to copy a type or a number.
- **The meaning is only in the text.** To a compiler, the results of `open()` and `getpid()` are both an `int`. Only the text says that one is a file descriptor and the other one a process. A developer reads it and writes it into these files, with the names of the parameters.

## The Sources

| Library                             | Types and values (scripts)                             | Meaning (developer)                                                                                                                                              |
| ----------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C library, dynamic linker           | Headers of the NDK and the iOS SDK                     | [man7.org](https://man7.org/linux/man-pages/), where the headers of the NDK link to as well                                                                      |
| C library, only on Android          | Headers of the NDK                                     | man7.org, or the header in the [source of Android](https://android.googlesource.com/platform/bionic/)                                                            |
| C library, only on iOS              | Headers of the iOS SDK, `ptrace.h` from Apple's source | [Apple's man pages for iOS](https://developer.apple.com/library/archive/documentation/System/Conceptual/ManPages_iPhoneOS/)                                      |
| Log, `android_dlopen_ext` (Android) | Headers of the NDK                                     | [NDK reference](https://developer.android.com/ndk/reference)                                                                                                     |
| CommonCrypto (iOS)                  | Headers of the iOS SDK                                 | The comments in [Apple's headers](https://github.com/apple-oss-distributions/CommonCrypto)                                                                       |
| Security framework (iOS)            | Headers of the iOS SDK                                 | [Apple's documentation](https://developer.apple.com/documentation/security)                                                                                      |
| Core Foundation, Network (iOS)      | Headers of the iOS SDK                                 | Apple's documentation: [Core Foundation](https://developer.apple.com/documentation/corefoundation), [Network](https://developer.apple.com/documentation/network) |
| BoringSSL and OpenSSL               | Headers of Android's BoringSSL                         | [Documentation of OpenSSL](https://docs.openssl.org/3.0/man3/)                                                                                                   |
| SQLite                              | Header of Android's SQLite                             | [Documentation of SQLite](https://www.sqlite.org/c3ref/funclist.html)                                                                                            |
| SQLCipher                           | Header of WCDB's copy                                  | The comments in the same header                                                                                                                                  |

man7.org documents Linux, so it can differ from Android and iOS:

- **Parameters:** the header of the platform decides. The script stops if their number doesn't fit.
- **Meaning:** for a function of both platforms, read Apple's man page too. If the platforms differ, write the function into the `android:` and the `ios:` block instead of the common `functions`.

## Example: `open`

The headers of both platforms declare the function. This is the one of the NDK:

```c
int open(const char* _Nonnull __path, int __flags, ...);
```

The script takes `const char *`, `int`, and `int` for the return value. The rest is in the text of [`open(2)`](https://man7.org/linux/man-pages/man2/open.2.html):

| The text says                                                                     | The developer writes                                      |
| --------------------------------------------------------------------------------- | --------------------------------------------------------- |
| The first parameter is `path`. Its type already says that it is text              | `path`                                                    |
| `flags` has one access mode, and other flags that are "bitwise ORed"              | `[flags, { decoder: { bitmask: openFlags } }]`            |
| `...`: [optional arguments](../docs/hook-declaration.md#c-functions), here `mode` | Nothing. frooky can't know whether the caller passed them |
| "return the new file descriptor"                                                  | `decoder: fd`                                             |
| "On error, -1 is returned and `errno` is set"                                     | `errno: true`                                             |

This is the mapping in [`platform.yaml`](./platform.yaml):

```yaml
open: { params: [path, [flags, { decoder: { bitmask: openFlags } }]], returns: { decoder: fd, errno: true } }
```

The script puts both together. The result is the frooky signature, in the table of the agent. You don't edit this line:

```typescript
open: { params: [["const char *", "path"], ["int", "flags", { decoder: { bitmask: "openFlags" } }]], returns: ["int", { decoder: "fd", errno: true }] },
```

## What to Write for Which Text

| The text says                                         | You write                                           | Example                |
| ----------------------------------------------------- | --------------------------------------------------- | ---------------------- |
| Text that ends with a null byte, or a plain number    | Only the name                                       | `getenv`               |
| A file descriptor                                     | `decoder: fd`                                       | `close`                |
| Flags that can be combined                            | `decoder: { bitmask: <set> }`                       | `open`                 |
| One of several constants                              | `decoder: { constant: <set> }`                      | `kill`                 |
| The function writes into it                           | `direction: out`                                    | `stat`                 |
| The function reads it and writes into it              | `direction: inout`                                  | `accept`               |
| A buffer whose length is another parameter            | `slice: { length: <parameter> }`                    | `write`                |
| A buffer whose length is the return value             | `direction: out, slice: { length: $ret }`           | `read`                 |
| A list that ends with `NULL`                          | `decoder: nullTerminatedArray`                      | `execve`               |
| A socket address                                      | `decoder: sockaddr, slice: { length: <parameter> }` | `connect`              |
| Text in UTF-16                                        | `decoder: utf16`                                    | `sqlite3_prepare16_v2` |
| A key or a salt                                       | `byteFormat: hex`, as its bytes can look like text  | `CCCrypt`              |
| A pointer to something that can't be read reliably    | `address: true`                                     | `realpath`             |
| It returns -1 or `NULL` on an error, and sets `errno` | `errno: true` in `returns`                          | `open`                 |
| It returns the error code itself                      | No `errno`                                          | `posix_spawn`          |

**Names of parameters:** take those of the text. If the header has other ones, e.g. `__path`, leave out the underscores.

**Constants:** only write their names into a set, e.g. `ptraceDarwin: [PT_TRACE_ME, PT_ATTACH, PT_DENY_ATTACH]`. The script takes the values from the header, also if one is defined by another name.

**Structs:** only write the names of the fields, with the same settings as for a parameter. The script adds the types, the offsets and the size.

## Which File

The comment at the top of each file explains its format.

| To add                                                      | Edit                                               |
| ----------------------------------------------------------- | -------------------------------------------------- |
| A function of the NDK or the iOS SDK, and its own constants | [`platform.yaml`](./platform.yaml)                 |
| A function of a third-party library, and its own constants  | [`third_party.yaml`](./third_party.yaml)           |
| A struct of the NDK or the iOS SDK                          | [`structs.yaml`](./structs.yaml)                   |
| Flags and constants that hook files can name, `errno` names | [`system_constants.yaml`](./system_constants.yaml) |
| Constants of Apple's enums whose names would be wrong       | [`enums.yaml`](./enums.yaml)                       |

Only add what is public and stable, as the tables serve every version of Android and iOS. What only one platform has belongs in an `android:` or `ios:` block.

## Add a Function

1. **Find its text** in one of [the sources](#the-sources), and check that the headers of the platform declare it.
2. **Write its mapping** below its library. If the library isn't in the file yet, add it with a `# Source:` comment above it that links to its documentation, once for all of its functions. A library has:

   | Key         | What it has                                                                                                    |
   | ----------- | -------------------------------------------------------------------------------------------------------------- |
   | `headers`   | The headers that declare the functions of the library                                                          |
   | `modules`   | The file that exports them on each platform. Third-party libraries have none, as apps ship them under any name |
   | `downloads` | A header that the SDK leaves out, with its address at a fixed version                                          |
   | `aliases`   | Other names of the same function, e.g. `open64: open`                                                          |

3. **Generate the tables,** from the root of the repository:

   ```bash
   uv run scripts/generate_android_sdk_tables.py   # any OS with the Android NDK
   uv run scripts/generate_ios_sdk_tables.py       # a Mac with the newest Xcode
   ```

   An entry in an `android:` block only changes the Android tables. An entry for iOS or for both platforms needs the Mac: without one, the `sdk-tables` check fails until somebody has generated the iOS tables.

4. **Compare the new frooky signature in the table with the specification.** Never edit a `*.generated.ts` file.
5. **Test it on a device,** with an agent test that calls the function. For Android (iOS: see [Testing](../docs/develop.md#testing)):

   ```bash
   cd frooky/agent
   npm run frida-test:android -- -U ./src/android/native/decoders/framework
   ```

6. **Build the agent** with `uv run scripts/compile_agent.py --dev` before you try the function with `frooky`. The agent tests don't need it.
7. **Add it to [Known Functions](../docs/known-functions.md)** by hand.
8. **Commit the list and the tables together.** CI doesn't generate them, but it runs the `sdk-tables` check, which fails if a table is older than its list.

Generate the tables after a new NDK or Xcode too, as the `sdk-tables` check doesn't notice it. With `--check`, the scripts only compare and write nothing.

A new set in `system_constants.yaml` is also a new name in the hook-file format: follow the [`change-hook-schema`](../.agents/skills/change-hook-schema/SKILL.md) skill.

## What the Scripts Can't Check

The scripts stop if a mapping doesn't fit the header: an unknown function, constant, field or setting, another number of parameters, a `slice` with an unknown name, or a `char *` that isn't `const` and has no `slice`, `direction` or `address`.

They don't read the text, so they accept all of these. Compare the mapping with the documentation of the function:

- Names in the wrong order: a parameter is matched to the header only by its position.
- A wrong or missing `direction`, `decoder` or `errno`.
- A `void *` without a `slice`: the event only has the address.
- A length in another unit than in the text.
- A missing `byteFormat: hex` for a key or a salt.
- A wrong file in `modules`: frooky then doesn't know the function.

## Related Pages

- [Generated SDK Tables](../scripts/AGENTS.md#generated-sdk-tables): every table, its source and its rules, also the tables of iOS that need no list
- [Known Functions](../docs/under-the-hood/native.md#known-functions) and [Structs](../docs/under-the-hood/native.md#structs) in Under the Hood: how the agent uses the tables
