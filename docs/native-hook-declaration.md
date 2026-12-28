# Native Hook Declaration

A native hook collection hooks functions of one native module, e.g. of a shared library such as `libssl.so`. `module` is the file name of the module, not its path. Write a symbol without whitespace.

Native hooks work on Android and iOS. The examples use Android's libraries. On iOS, a module is e.g. `libsystem_c.dylib`, a framework binary such as `Security`, or the app's main binary.

> [!TIP]
> [Best Practices](./best-practices.md#copy-the-official-declaration) says how to declare a native hook well.

<!-- TOC -->

- [Structure](#structure)
- [Basic Usage](#basic-usage)
  - [Modules With the Same Name](#modules-with-the-same-name)
  - [Known Functions](#known-functions)
  - [Functions From Other Libraries](#functions-from-other-libraries)
- [Symbol Wildcards](#symbol-wildcards)
- [Module Wildcards](#module-wildcards)
- [Hooking Functions Without a Symbol](#hooking-functions-without-a-symbol)
  - [Finding the Offset](#finding-the-offset)
- [Parameters and Return Values](#parameters-and-return-values)
  - [Optional Arguments](#optional-arguments)
- [Settings](#settings)

<!-- /TOC -->

## Structure

```yaml
module: <module name>
settings:                               # Optional. Override the file's settings for this collection
  <settings>
hooks:
  - <symbol>                            # short form
  - [<symbol>, { <settings> }]          # short form with settings
  - symbol: <symbol>                    # long form, or `offset: <offset>`
    params:                             # Optional
      - <type>
      - [<type>, <name>]                                          # The events show the name next to the value
      - [<type>, { <settings> }]
      - [<type>, <name>, { <settings> }]
      - { type: <type>, name: <name>, settings: { <settings> } }  # The same in the long form
    returns: <type>                     # Optional. In the same forms as a parameter, e.g. [<type>, { <settings> }]
    settings:                           # Optional. Override the collection's settings for this hook
      <settings>
```

| Form                | Use it to                                                                                                                                  |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Short               | Record the calls of a function, with the arguments and return value of a [known function](#known-functions)                                |
| Short with settings | The same, with its own `settings`                                                                                                          |
| Long                | Decode arguments (`params`) and the return value (`returns`), hook by [`offset`](#hooking-functions-without-a-symbol), or set own settings |

A native function has no type information at runtime, so frooky decodes the common C functions it [knows](#known-functions), and otherwise only what `params` and `returns` declare. See [Parameters and Return Values](#parameters-and-return-values).

## Basic Usage

```yaml
module: libssl.so
hooks:
  - SSL_new
  - SSL_free
```

This hooks these two functions of [OpenSSL](https://docs.openssl.org/master/man3/SSL_new/):

```c
SSL *SSL_new(SSL_CTX *ctx);
void SSL_free(SSL *ssl);
```

### Modules With the Same Name

An app can load several modules with the same file name. On Android, for example, the system and Java's crypto (Conscrypt) each have their own `libcrypto.so`, and an app can ship a third one.

- **A hook with a `symbol`** hooks the function in each of them that has it, also in one that loads later.
- **A hook with an [`offset`](#hooking-functions-without-a-symbol)** hooks only one module, as an offset only fits one build. frooky warns if there are several, and names the path of the one it hooked.

### Known Functions

frooky knows the parameters and return values of common C functions, so a hook on one of them needs no declaration:

```yaml
module: libc.so
hooks:
  - open
  - connect
```

This records, for example:

| Call      | Arguments                                                         | Return value                                                           |
| --------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `open`    | `path: "/data/.../token.txt"`, `flags: ["O_RDONLY", "O_CLOEXEC"]` | `"value": { "fd": 42, "path": "/data/.../token.txt" }`                 |
| `connect` | `fd: { "fd": 57, ... }`, `addr: "192.0.2.1:443"`, `addrlen: 16`   | `"value": -1, "errno": { "number": 111, "name": "ECONNREFUSED", ... }` |

If a call of the C library fails, [`errno`](./decoders/settings.md#errno-add-the-error-code-of-a-failed-call) tells why.

- **Your declaration wins, and frooky fills in the rest.** If a hook only declares `params`, frooky still decodes the return value and `errno`, but only the declared arguments. If it only declares `returns`, frooky still decodes the arguments. With both, only your declaration counts, e.g. `params: []` and `returns: void` record just the calls.
- **Settings apply to the known values too**, e.g. `[SSL_write, { byteFormat: hex }]` shows the plaintext as hex. To change a single argument, e.g. with an `argFilter`, declare the `params` up to it:

  ```yaml
  module: libc.so
  hooks:
    - symbol: unlink
      params:
        - [const char *, path, { argFilter: { startsWith: /data/ } }]
  ```

- **A call that never returns isn't recorded** if frooky decodes a return value or an `out` or `inout` parameter, e.g. an `execve` that succeeds. With `returns: void` and only `in` parameters, such a call is recorded when the function is entered.
- **Wildcards work too.** With `inet_*`, frooky decodes each function it knows and only records the calls of the others.
- **The list is a selection** of common functions, not the whole API of a library. Declare any other function.
- **The functions of OpenSSL and SQLite are known in every module**, as many apps ship their own copy. So the list only has names that clearly belong to them (`SSL_`, `EVP_`, `sqlite3_`). It has no `SHA256` or `RAND_bytes`, for example, as an app's own library can have a function of that name with other parameters.
- The function must be called by its exported symbol. A copy of OpenSSL that is stripped and linked into an app's library has none.

[Known Functions](./known-functions.md) lists all of them.

### Functions From Other Libraries

frooky only hooks a function that the module defines itself. A function the module calls from a library it links, e.g. `malloc` from `libc.so`, isn't the module's: a hook on it would record the calls of the whole process. frooky skips such a hook with a warning that names the library that defines it:

```text
Skipping hook for 'malloc'. Module 'libfoo.so' doesn't define it but links it from 'libc.so': hook it there with 'module: libc.so', and with 'callerFilter: { equals: libfoo.so }' for its calls from 'libfoo.so' only.
```

To record the module's calls of such a function, hook it in the library that defines it, with a [caller filter](./event-filters.md#filter-by-caller) on the module:

```yaml
module: libc.so
settings:
  callerFilter: { equals: libfoo.so }
hooks:
  - malloc
```

## Symbol Wildcards

A `*` or `**` in a symbol matches any characters, also none. frooky hooks every exported function of the module whose name matches.

```yaml
module: libc.so
hooks:
  - inet_*        # inet_addr, inet_aton, inet_ntop, inet_pton, ...
  - "*addrinfo"   # getaddrinfo, freeaddrinfo
```

- A pattern only matches exported functions, not exported variables. A symbol that names an exported variable is skipped with a warning.
- `params` and `returns` apply to every matching function, so only use them for functions with the same signature.
- If several matching names belong to one function (e.g. `memcpy` and `memmove` in some libcs), frooky hooks it once, under the first name.
- Functions that frooky never hooks (e.g. `pthread_getspecific`, see [Blocked Functions](./app-stability.md#blocked-functions)) are skipped with a warning, also when a pattern matches them. A broad pattern on `libc.so` can still match functions the app calls very often, which slows it down.

See [`03_symbol_wildcards.yaml`](./examples/android/native/01_basic_hooking/03_symbol_wildcards.yaml).

## Module Wildcards

A `*` or `**` in `module` matches any characters, also none. frooky hooks each declared function in every matching module that exports it: in the modules loaded already, and in each matching module that loads later, while it loads.

```yaml
module: libssl*.so      # libssl.so, libssl3.so, libssl_static.so, ...
hooks:
  - SSL_write
  - SSL_read*           # also with a symbol wildcard
```

- The pattern matches the module's file name, not its path.
- A matching module that doesn't export the function is skipped without a warning. The hook waits until a matching module with the function loads.
- `offset` needs an exact module name: an offset only fits one build of one library.
- A function that several loaded modules export is hooked once, e.g. `CC_SHA256` on iOS, which `libSystem.B.dylib` re-exports from `libcommonCrypto.dylib`.
- A broad pattern, e.g. `lib*.so`, searches the exports of every module it matches, which takes time at startup and whenever a matching module loads.
- The [hook statistics](./cli.md#hook-statistics) list each hooked function with its module.

See [`04_module_wildcards.yaml`](./examples/android/native/01_basic_hooking/04_module_wildcards.yaml).

## Hooking Functions Without a Symbol

A function the module doesn't export, e.g. one found by reverse engineering a stripped library, is hooked by `offset`: its offset from the module's base address. Every hook has exactly one of `symbol` or `offset`.

```yaml
module: libfoo.so
hooks:
  - offset: 0x1a2b4
    params:
      - [const char *, input]
      - [size_t, length]
    returns: int
```

frooky hooks the function at `<base address of libfoo.so> + 0x1a2b4`. Write the offset in one of these forms:

| Form                            | Example                | Rules                                                                                                       |
| ------------------------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------- |
| A YAML number                   | `0x1a2b4`              | A whole number that isn't negative. Without `0x`, it is decimal, also with leading zeros: `0001234` is 1234 |
| A string of `0x` and hex digits | `"0x000000000001A2B4"` | Leading zeros are allowed                                                                                   |

frooky rejects any other string, e.g. one with `0X` or spaces, or one without `0x`, as `"1234"` could be meant as hex or decimal.

Events of these hooks contain `offset` instead of `symbol`, see [Output](./output.md#native-events).

### Finding the Offset

Take the function's address from your disassembler and subtract the image base the disassembler loaded the module at:

| Disassembler | Default image base for a `.so` | Function shown at | `offset`  |
| ------------ | :----------------------------: | :---------------: | :-------: |
| IDA          |             `0x0`              |     `0x1a2b4`     | `0x1a2b4` |
| Ghidra       |           `0x100000`           |    `0x11a2b4`     | `0x1a2b4` |

Ghidra shows the image base in _Window → Memory Map_, where you can also set it to `0` to copy addresses unchanged. Check the image base of other tools before copying addresses.

On iOS, disassemblers usually load an app's main binary at `0x100000000`, as its `__TEXT` segment says (`otool -l`): subtract that. This is also how to hook the app's own Swift functions in a stripped app. frooky then reads their arguments as C values, by the Swift calling convention, see [`04_offsets.yaml`](./examples/ios/swift/08_stripped_apps/04_offsets.yaml).

- **Use the virtual address, not the file offset.** A hex editor shows positions in the file, which often differ from the virtual address of the code.
- **An offset only fits one build and one ABI of the module.** After an app update, or for the `arm64-v8a` and `x86_64` copies of a library, the offsets differ.
- **frooky can't detect a wrong function.** It only skips a hook whose offset is outside the module, in its file header (ELF on Android, Mach-O on iOS) or not in code.

## Parameters and Return Values

For a function that frooky doesn't [know](#known-functions), or to decode a value differently, write `params` and `returns` as C types, optionally with a name and settings:

```yaml
module: libcrypto.so
hooks:
  - symbol: PKCS5_PBKDF2_HMAC
    params:
      - [const char *, pass, { slice: { length: passlen } }]
      - [int, passlen]
      - [const unsigned char *, salt, { slice: { length: saltlen } }]
      - [int, saltlen]
      - [int, iter]
      - [const EVP_MD *, digest]
      - [int, keylen]
      - [unsigned char *, out, { direction: out, slice: { length: keylen }, decoder: hex }]
    returns: int
```

This hooks this function of [OpenSSL](https://docs.openssl.org/master/man3/PKCS5_PBKDF2_HMAC/):

```c
int PKCS5_PBKDF2_HMAC(const char *pass, int passlen,
                      const unsigned char *salt, int saltlen, int iter,
                      const EVP_MD *digest,
                      int keylen, unsigned char *out);
```

- **The last parameters can be left out.** Without `returns`, the event has no `returnValue`.
- **How each type is decoded,** e.g. `char *` as a string and `int *` as the `int` it points to: [Decoders for Native Hooks](./decoders/native.md)
- **Buffers and output parameters** need a [`slice` or a `direction`](./decoders/settings.md).
- **A library's own names for basic types,** e.g. `GLfloat`: say what they stand for with [`types`](./decoders/README.md#types-decode-all-values-of-a-type).
- **A pointer to a struct:** `types` also has the fields of a [struct](./decoders/native.md#structs), so that it is decoded.

[All Settings](./hook-files.md#all-settings) says which settings a parameter and a return value can have.

Examples: [`01_values_and_pointers.yaml`](./examples/android/native/02_parameters_and_return_values/01_values_and_pointers.yaml), [`03_return_values.yaml`](./examples/android/native/02_parameters_and_return_values/03_return_values.yaml)

### Optional Arguments

The optional arguments of a C function (`...`), e.g. the `mode` of [`open`](https://www.man7.org/linux/man-pages/man2/open.2.html), can be declared like other parameters. frooky can't know whether the caller passed them: if not, the value has no meaning. The other arguments tell, e.g. `mode` only counts if `flags` contains `O_CREAT` or `O_TMPFILE`.

> [!IMPORTANT]
> On iOS, leave optional arguments out. They are passed in another place than the other arguments, so frooky shows a wrong value even if the caller passed them.

## Settings

`settings` can be set on the collection or on a hook, see [All Settings](./hook-files.md#all-settings):

```yaml
module: libssl.so
settings:
  nativeStackTrace: true
  maxStackFrames: 10
  callerFilter: { equals: libapp.so }
hooks:
  - SSL_write
```

> [!WARNING]
> Don't capture stack traces on high-frequency libc functions such as `open`, `read` or `malloc`, see [Low-Level Functions](./app-stability.md#low-level-functions).
>
> On iOS, frooky doesn't detect calls that run while dyld loads a library, so be careful with `nativeStackTrace` on low-level functions there.
