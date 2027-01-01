# Native Hooks (Android, iOS)

A `module` collection hooks C and C++ functions of one native module. A native function has no type information at runtime, so frooky decodes the common C functions it knows, and otherwise only what `params` and `returns` declare.

```yaml
hookCollections:
  # Docs: https://man7.org/linux/man-pages/man2/open.2.html
  - module: libc.so
    settings:
      callerFilter: { equals: libapp.so }
    hooks:
      - open # short form: a known function, decoded without a declaration
      - [connect, { maxLength: 64 }] # short form with settings

  # Docs: https://docs.openssl.org/master/man3/SSL_CTX_use_certificate/
  - module: libssl.so
    hooks:
      - symbol: SSL_use_certificate_file # long form: your own declaration
        params:
          - [SSL *, ssl]
          - [const char *, file]
          - [int, type]
        returns: int
```

## Modules

- **`module` is the file name, never a path.**
  - Android: `libc.so`, `libssl.so`, `libcrypto.so`, or the app's own `lib<name>.so`.
  - iOS: a dylib such as `libcommonCrypto.dylib`, a framework binary such as `Security`, or the app's main binary, e.g. `MyApp`.
- **Several modules can have the same name,** e.g. the `libcrypto.so` of Android and one that the app ships. A hook with a `symbol` hooks the function in all of them, also in those that load later. An `offset` only fits one build, so it hooks one module, and frooky logs which.
- **A `*` in `module` matches any characters**, e.g. `libssl*.so` or `libsystem_*.dylib`. A broad pattern such as `lib*.so` searches every matching module and takes time.
- **frooky only hooks a function that the module defines itself.** A hook on `malloc` in `libfoo.so` is skipped with a warning. To record the calls of a module, hook the function where it is defined, with a filter:

  ```yaml
  - module: libc.so
    settings:
      callerFilter: { equals: libfoo.so }
    hooks:
      - malloc
  ```

- **A module that loads later is hooked while it loads**, before its constructors and `JNI_OnLoad` run. Until then the hook is `waiting`.

## Known Functions

frooky has a frooky signature for common C functions, with the types and the meaning of their parameters and return values: the C library (`open`, `read`, `connect`, ...), OpenSSL and BoringSSL (`SSL_`, `EVP_`), SQLite (`sqlite3_`), and on iOS CommonCrypto and the Security framework. [Known Functions](https://github.com/frooky-org/frooky/blob/main/docs/known-functions.md) lists them.

- **Use the short form for them.** Their arguments have names, buffers have their `slice`, and failed calls of the C library their `errno`.
- **Your declaration wins, and frooky fills in the rest.** To change one argument, e.g. with an `argFilter` or a `decoder`, declare the `params` up to it, and every later one you want to see: only declared parameters are decoded. Leave `returns` out, so that frooky still decodes the return value with `errno`.

  ```yaml
  - module: libc.so
    hooks:
      - symbol: unlink
        params:
          - [const char *, path, { argFilter: { startsWith: /data/ } }]
  ```

- **OpenSSL and SQLite are known in every module**, as many apps ship their own copy. Only exported functions are found by name: a copy that is linked into an app's library is often not exported, and then needs an `offset`.
- **Wildcards work in a symbol**, e.g. `inet_*`. `params` and `returns` then apply to every matching function.

## Your Own Declaration

- **Write `params` and `returns` as C types** as in the documentation: `const char *`, `int`, `size_t`. Only a type with `[]` needs quotes, e.g. `"char *const []"`. Without them, only the call is recorded.
- **The last parameters can be left out.** A struct passed by value can't be decoded: leave it and the parameters after it out.
- **A pointer to a basic type is decoded as what it points to** (`char *` and `unsigned char *` as text, `int *` as the `int`), a `jstring` as its text and a `jbyteArray` as its bytes. Any other pointer, e.g. `SSL *`, is its address. So is a pointer to a function, e.g. `"int (*)(void *, int)"`: a type with a comma needs quotes.
- **A pointer to a struct is decoded as its fields**, if `types` lists them in the order of the C declaration, each like a parameter. A field takes `decoder` and `slice`, whose names are other fields. Copy the fields from the header, never guess.
- **Structs of the C library** such as `struct stat`, `struct timeval`, `struct addrinfo` and `struct sockaddr` need no entry, but can have one with settings, e.g. `struct stat: { decoder: { fields: [st_size] } }`, see [Known Structs](https://github.com/frooky-org/frooky/blob/main/docs/decoders/native.md#known-structs).
- **Unions and bit-fields** aren't supported: give the field after them an `offset`.
- **A struct can be C text instead**, copied from a header or a decompiler: `struct point: "struct point { int x; int y; };"`. Use it when no field needs a `slice` or a `decoder`, and give unknown type names such as `undefined4` their own entry in `types`.

  ```yaml
  types:
    struct buffer:
      fields:
        - [const uint8_t *, data, { slice: { length: len } }]
        - [uint32_t, len]
        - ["char[16]", label]

  hookCollections:
    - module: libapp.so
      hooks:
        - symbol: send_buffer
          params:
            - [const struct buffer *, buffer]
  ```

- **A type name frooky doesn't know**, e.g. `GLfloat`, `wchar_t` or an enum of a library, needs an entry in `types` at the top of the file. Otherwise frooky skips the hook with a warning. Look the name up in the headers, never guess: a wrong type can make the parameters after it wrong.

  ```yaml
  types:
    GLfloat: float
    GLenum: unsigned int

  hookCollections:
    - module: libGLESv2.so
      hooks:
        - symbol: glClearColor
          params: [[GLfloat, red], [GLfloat, green], [GLfloat, blue], [GLfloat, alpha]]
  ```

  With `[type, { settings }]`, the entry also says how all values of the type are decoded, also those of known functions: `enum log_level: [int, { decoder: { constant: { DEBUG: 3, INFO: 4 } } }]`.

- **A buffer without a terminator needs its length:** `{ slice: { length: <name of the length parameter> } }`. For a buffer the function fills, add `direction: out`; its length can be the return value, `$ret`:

  ```yaml
  - module: libc.so
    hooks:
      - symbol: read
        params:
          - [int, fd]
          - [void *, buf, { direction: out, slice: { length: $ret } }]
          - [size_t, count]
        returns: ssize_t
  ```

- **`hex` and `sha256` need this length too:** without it, they only decode a `char *`, a UTF-16 text or a known struct. On a `void *` or a `uint8_t *`, frooky logs a warning and shows the address or the first number.
- **Arrays:** `"int[4]"` is an array of 4 elements. A decoder applies to each of them, e.g. `["int[2]", pipefd, { direction: out, decoder: fd }]` for `pipe`.
- **Native decoders:** `fd` (an `int` as its file or socket), `utf16` and `nullTerminatedArray`. A `struct sockaddr *` is shown as its address without one.
- **Constants of system calls by name:** `{ bitmask: openFlags }`, also with `mmapProt`, `mmapFlags`, `dlopenFlags` and `socketType`, and `{ constant: socketDomain }`.
- **Why a call failed:** `errno: true` on the return value, e.g. `returns: [int, { decoder: fd, errno: true }]`.
- **On iOS**, a parameter declared as an enum of Apple's, e.g. `[SecPadding, padding]`, is shown by name. Leave the optional arguments (`...`) of a C function out there, as frooky shows a wrong value for them.

## Functions That Aren't Exported

A function the module doesn't export is hooked by its offset from the module's base address:

```yaml
- module: libfoo.so
  hooks:
    - offset: 0x1a2b4
      params:
        - [const char *, input]
        - [size_t, length]
      returns: int
```

- Take the function's address from the disassembler and subtract the image base it loaded the module at (IDA: `0x0`, Ghidra: `0x100000` for a `.so`; an iOS main binary: usually `0x100000000`).
- An offset only fits one build and one architecture of the module, and needs an exact `module` name.

## Timing and Filters

- **`callerFilter`** compares the name of the module that calls the function directly, e.g. `{ equals: libapp.so }` or, on iOS, `{ startsWith: MyApp }`. It needs no stack trace and is the cheapest way to drop calls.
  - It never sees Java callers: for a call that Java code causes, the caller is e.g. `libart.so`. Hook the Java API instead.
  - A libc function called from inside libc, e.g. `open` from `fopen`, has `libc.so` as its caller. Hook the function the app calls, and the fortified variants such as `__open_2`.
- **Stack traces:** `nativeStackTrace`, and on Android also `javaStackTrace`.
- **Android, spawned app:** native hooks are installed at `targetReady`. Most apps load their libraries after it, and frooky hooks them while they load. `installEarly: true` installs them at spawn, for code that runs before the app's own. Give frequent libc functions a `callerFilter` that names the app's modules then, not one with `not`.
- **iOS:** hooks are installed right away, and there is no `installEarly`.

## Low-Level and Blocked Functions

Everything in the process calls `open`, `read`, `write`, `malloc`, `free` or `memcpy`, often on small stacks. For these functions:

1. Set a `callerFilter` to the app's own modules. A hook on `write` always needs one on Android, as Frida calls `write` itself while it holds a lock, which can freeze the app. `{ matches: . }` leaves out only the calls of Frida.
2. Leave stack traces and `installEarly` off.
3. Add an `argFilter`, e.g. `{ startsWith: /data/ }` on a path.

frooky skips hooks on `mmap` (hook `open` or `openat` to see which files the app opens), `munmap`, `pthread_getspecific`, `pthread_setspecific` and, on Android, `mremap` and `dlopen` of `libdl.so` (hook `android_dlopen_ext` with care instead). With `--runtime v8`, also `memset` and `clock_gettime`.

More: [Hook Declaration](https://github.com/frooky-org/frooky/blob/main/docs/hook-declaration.md#native-hooks), [Decoders for Native Hooks](https://github.com/frooky-org/frooky/blob/main/docs/decoders/native.md), [Named Decoders](https://github.com/frooky-org/frooky/blob/main/docs/decoders/named-decoders.md) (`fd`, `utf16`, ...), [frooky and App Stability](https://github.com/frooky-org/frooky/blob/main/docs/app-stability.md), [Hook Installation Timing](https://github.com/frooky-org/frooky/blob/main/docs/hook-installation-timing.md), examples for [Android](https://github.com/frooky-org/frooky/tree/main/docs/examples/android/native) and [iOS](https://github.com/frooky-org/frooky/tree/main/docs/examples/ios/native).
