# Decoders for Native Hooks

How frooky shows the parameters and return values of C and C++ functions. [Decoders](./decoders.md) describes the settings and the decoders that all hooks share, and [How frooky Picks a Decoder](./decoder-resolution.md) which one a value gets.

<!-- TOC -->

- [What frooky Shows](#what-frooky-shows)
- [Own Type Names](#own-type-names)
- [Pointers and Arrays](#pointers-and-arrays)
- [Structs](#structs)
  - [Structs With Unknown Fields](#structs-with-unknown-fields)
  - [Structs as C Text](#structs-as-c-text)
  - [Known Structs](#known-structs)
- [UTF-16 Strings](#utf-16-strings)
- [File Descriptors](#file-descriptors)
- [Socket Addresses](#socket-addresses)
- [Constants of System Calls](#constants-of-system-calls)
- [errno](#errno)
- [Return Values](#return-values)

<!-- /TOC -->

## What frooky Shows

A native value has no type at runtime, so frooky uses the type from the hook file, or the one of a [known function](./native-hook-declaration.md#known-functions). Without a `decoder` for the value or its type, the type decides:

| Declared type                                                                                                                                                      | Shown as                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| A basic type, e.g. `int`, `size_t`, `bool` or `double`                                                                                                             | Its value, see [Numbers and Null](./output.md#numbers-and-null) for those that JSON can't hold |
| `jstring` and `jbyteArray`                                                                                                                                         | Their text and bytes, like the `String` and the `byte[]` in Java hooks                         |
| `char *`, `unsigned char *` without a [`length`](./decoders.md#slice-in-native-hooks), and a pointer to [UTF-16](#utf-16-strings) code units, e.g. `const jchar *` | Its text                                                                                       |
| Another pointer to a type that frooky knows, e.g. `int *` or `char **`, or an array                                                                                | What it points to or holds, see [Pointers and Arrays](#pointers-and-arrays)                    |
| A pointer to a struct of `types` or of the C library                                                                                                               | An object of its fields, see [Structs](#structs)                                               |
| Any other pointer, e.g. `SSL *`, `FILE *` or `jobject`                                                                                                             | Its address in hex                                                                             |
| Any other name                                                                                                                                                     | The hook is skipped, see [Own Type Names](#own-type-names)                                     |

- `const`, `volatile`, `restrict`, `_Nonnull` and `_Nullable` are ignored. A reference of C++, e.g. `int &`, is read like a pointer.
- Any other reference of JNI, e.g. `jobject`, has another address in each call. [`objectId: true`](./decoders.md#objectid-follow-an-object) shows its class and which object it refers to, on iOS also for an `id` and a value of Core Foundation.
- A plain `char` is a number from 0 to 255 on Android devices (arm64), and from -128 to 127 on iOS and in x86_64 emulators, as in C. `signed char` and `unsigned char` are the same everywhere.
- These POSIX names are known: `pid_t`, `uid_t`, `gid_t`, `id_t`, `key_t`, `mode_t`, `off_t`, `time_t`, `socklen_t`, `nfds_t`, `useconds_t`, `ino_t`, `in_addr_t` and `in_port_t`. The last two are in network byte order, so port 443 is shown as `47873`.
- **A struct passed by value** can't be decoded, only a [pointer to it](#structs). Leave out this parameter and all after it. On x86_64, a function that returns a struct of more than 16 bytes has a hidden first parameter: declare it as a `void *`.

**On Android,** the names of `jni.h` are known too, e.g. `jint`, `jboolean` and `jstring`. On Android 15 and newer, frooky checks a reference before it reads the object. If it isn't a valid one, or a `jstring` isn't a `String`, frooky logs a warning and shows the address.

**On iOS,** frooky knows these too:

- Apple's type names, e.g. `NSInteger`, `CGFloat`, `OSStatus`, `CFIndex`, `UInt32` and `CC_LONG`, and [Apple's enums](./decoders.md#ios-hooks-apples-enums).
- Values of Core Foundation, e.g. a `CFStringRef`, which are shown like the object in Objective-C hooks, and a `SecCertificateRef` as a [certificate](./decoders-objc.md#certificates).

## Own Type Names

Many libraries have their own names for basic types, e.g. `GLfloat` of OpenGL. [`types`](./decoders.md#types-decode-all-values-of-a-type) at the top of the hook file says what they stand for, like a `typedef` in C:

```yaml
types:
  GLfloat: float
  GLenum: unsigned int
  GLubyte: unsigned char

hookCollections:
  - module: libGLESv2.so
    hooks:
      - symbol: glClearColor
        params: [[GLfloat, red], [GLfloat, green], [GLfloat, blue], [GLfloat, alpha]]
      - symbol: glGetString
        params: [[GLenum, name]]
        returns: const GLubyte *
```

The event shows your name, and the value is decoded as the type it stands for: `{ "type": "GLfloat", "name": "red", "value": 0.5 }`.

With `[type, { settings }]`, an entry also says how all values of the type are decoded:

```yaml
types:
  enum log_level: [int, { decoder: { constant: { DEBUG: 3, INFO: 4, WARN: 5 } } }]
  uuid_t: [unsigned char *, { decoder: hex, slice: { length: 16 } }]
```

- The type is a basic type, a pointer, a [struct](#structs) or another name of `types`. A name can have several words, e.g. `enum log_level`.
- It also applies to pointers and arrays: `const GLubyte *` is read like `const unsigned char *`, and an `enum log_level *` shows the name of the constant that it points to.
- It applies to every native hook of the file, to the C values of Objective-C hooks, and to the values of [known functions](./native-hook-declaration.md#known-functions).
- Use it for types whose size or sign depends on the platform and that frooky doesn't know, e.g. `dev_t`, `nlink_t`, `clock_t`, `suseconds_t`, `sa_family_t` and `wchar_t`.
- A name in `types` wins over one that frooky knows.

frooky skips a hook with an unknown name and logs the name. It doesn't guess, as a wrong type can also make the parameters after it wrong: a `float` is passed in another register than an integer.

See [`06_own_type_names.yaml`](./examples/android/native/03_decoders/06_own_type_names.yaml) and [`11_types_with_settings.yaml`](./examples/android/native/03_decoders/11_types_with_settings.yaml).

## Pointers and Arrays

| Declared                                      | Decoded as                                                                                                                               |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `int *`                                       | One `int`                                                                                                                                |
| `char *`, `unsigned char *`                   | The text up to the `\0`                                                                                                                  |
| `char **`                                     | The text of the first pointer                                                                                                            |
| `int *` with `slice: { length: n }`           | An array of `n` elements, e.g. `[3, 1, 4]`                                                                                               |
| `char **` with `slice: { length: n }`         | An array of `n` texts, e.g. `["alpha", "beta"]`                                                                                          |
| `char **` with `decoder: nullTerminatedArray` | An array up to the NULL pointer                                                                                                          |
| `int[4]`, `char *[2]`                         | An array of its elements, as C declares how many there are                                                                               |
| `void *`, `SSL *`                             | Its address. With the `length` of a `slice`, the bytes of the buffer, see [`slice` in native hooks](./decoders.md#slice-in-native-hooks) |

NULL is `null`, and memory that can't be read is shown as its address. `char *[]` is the same as `char **`. The `length` of byte pointers such as `void *` or `char *` is in bytes.

```yaml
module: libreceiveFundamentalReference.so
hooks:
  - symbol: count_chars
    params:
      - [const char **, strings, { slice: { length: count } }]
      - [int, count]
```

[`execve`](https://www.man7.org/linux/man-pages/man2/execve.2.html) passes arrays that end with a NULL pointer and have no count:

```yaml
module: libc.so
hooks:
  - symbol: execve
    params:
      - [const char *, path]
      - ["char *const []", argv, { decoder: nullTerminatedArray }]
      - ["char *const []", envp, { decoder: nullTerminatedArray, maxItems: 20 }]
    returns: int
```

`argv` is decoded as e.g. `["ls", "-l", "/sdcard"]`. Without `nullTerminatedArray`, it would be only `"ls"`. Elements of a type that frooky doesn't know, e.g. of a `FILE **`, are shown as addresses.

A decoder for one value also works on a pointer or an array: it decodes each value that this holds, e.g. `hex` on a `char **` the bytes of each text. [`pipe`](https://www.man7.org/linux/man-pages/man2/pipe.2.html), for example, writes two file descriptors:

```yaml
module: libc.so
hooks:
  - symbol: pipe
    params:
      - ["int[2]", pipefd, { direction: out, decoder: fd }]   # [{ "fd": 5, "path": "pipe:[678]" }, { "fd": 6, "path": "pipe:[678]" }]
```

See [`02_pointers_and_arrays.yaml`](./examples/android/native/03_decoders/02_pointers_and_arrays.yaml).

## Structs

`types` also says which fields a struct has. A parameter, a return value or a field that points to it is then decoded as an object of its fields:

```yaml
types:
  struct point:
    fields:
      - [int, x]
      - [int, y]
  struct report:
    fields:
      - [uint8_t, version]
      - [const uint8_t *, payload, { slice: { length: payload_len } }]
      - [uint32_t, payload_len]
      - ["char[12]", label]
      - [struct point, origin]
      - [const struct point *, points, { slice: { length: point_count } }]
      - [uint16_t, point_count]

hookCollections:
  - module: libreceiveStruct.so
    hooks:
      - symbol: send_report
        params:
          - [const struct report *, report]
```

```json
{
  "type": "const struct report *",
  "name": "report",
  "value": {
    "version": 2,
    "payload": "0xdeadbeef",
    "payload_len": 4,
    "label": "temperature",
    "origin": { "x": 7, "y": -8 },
    "points": [{ "x": 1, "y": -2 }, { "x": 3, "y": 4 }],
    "point_count": 2
  }
}
```

Write the fields in the order of the declaration in C, each as `[type, name]`, like a parameter. frooky places them as a C compiler does, with the padding between them, for the architecture of the app.

| Field                                         | Decoded as                                                                    |
| --------------------------------------------- | ----------------------------------------------------------------------------- |
| A basic type or a name of `types`             | Its value                                                                     |
| A pointer, e.g. `const char *`                | As a parameter of this type, see [Pointers and Arrays](#pointers-and-arrays)  |
| `char[n]`                                     | The text up to the `\0`, or all `n` bytes                                     |
| Another array, e.g. `uint8_t[16]` or `int[4]` | The bytes of the buffer, or an array of its elements, also `int[2][3]`        |
| A struct, or an array of structs              | An object of its fields, or an array of them                                  |
| A pointer to a struct                         | An object of its fields. With `slice: { length: n }`, an array of `n` structs |

- **Settings of a field:** `decoder`, `slice`, `byteFormat`, `maxLength`, `maxItems`, `maxDepth` and `maxBytesRead`, as for a parameter. A name in `slice` is another field of the same struct. Other limits are those of the parameter.
- **Parameters:** a `struct report *` with [`direction: out`](./decoders.md#direction-declare-the-time-of-decoding) is decoded after the call, a `struct report **` is followed twice, and with `slice: { length: n }` the parameter is an array of `n` structs.
- **Nested structs** count for [`maxDepth`](./decoders.md#maxitems-maxlength-and-maxdepth-limit-large-and-nested-values), so a list linked by a `next` pointer ends there.
- **Only some fields:** C needs all fields to know where each one is. `decoder` next to `fields` says which ones to show, e.g. `decoder: { fields: [version, label] }`, see [`fields`](./decoders.md#fields-choose-the-fields-to-show). `maxLength` and the other limits can be there too.
- **A `decoder` on the parameter wins**, e.g. `decoder: hex` shows the bytes of the struct.
- **Not supported:** unions, bit-fields, packed structs and arrays without a length. Give the fields after them an `offset`.

If frooky can't read something, it logs why and shows this:

- **A struct with a field of an unknown type:** a pointer to the struct is shown as its address.
- **A pointer in the struct to memory that can't be read:** its address, like for a parameter.
- **A field that can't be read itself:** `null`.

### Structs With Unknown Fields

`offset` says where a field starts, in bytes from the start of the struct, and `size` how large the struct is. With them, a struct only needs the fields you know:

```yaml
types:
  struct session:
    size: 64
    fields:
      - [const char *, user, { offset: 24 }]
      - [uint32_t, id]
```

A field without an `offset` follows the one before it. `size` is only needed for an array of structs, and for a struct inside another one if the fields after it have no `offset`.

### Structs as C Text

A struct can also be written as in C, so you can copy it from a header or from a decompiler such as Ghidra or IDA:

```yaml
types:
  u32: unsigned int
  struct point: "struct point { int x; int y; };"
  struct report: |
    struct report {
        uint8_t version;
        const uint8_t *payload;
        u32 payload_len;
        char label[12];
        struct point origin;
    };
```

- The text needs the `{ ... }` with the fields. What is before and after it is ignored, also a `typedef` and comments: the name of the struct is the key in `types`.
- A type name that frooky doesn't know, such as `u32` or `undefined4`, needs its own entry in `types`.
- A function pointer is shown as an address.
- C text has no `slice` and no `decoder`: a buffer such as `payload` is decoded like a [pointer](#pointers-and-arrays) without them. Write the struct with `fields` to add them.
- Not supported: a union, a bit-field, a struct or union declared inside the struct, an array length that is a macro, lines of the preprocessor such as `#ifdef`, several structs in one text, and packed structs. frooky logs which of them it found, and shows a pointer to the struct as an address.

See [`10_structs_from_c.yaml`](./examples/android/native/03_decoders/10_structs_from_c.yaml).

### Known Structs

frooky knows these structs of the C library, with their layout on each platform and architecture, so they need no entry in `types`:

| Struct                                                                                                          | Decoded as                                                                                                                            |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `struct timeval`, `struct timespec`, `struct tm`, `struct itimerval`, `struct utimbuf`, `struct tms`            | Their fields                                                                                                                          |
| `struct stat`, `struct statfs`, `struct statvfs`, `struct flock`                                                | Their fields, the times of `struct stat` as `struct timespec`                                                                         |
| `struct dirent`, `struct utsname`, `struct passwd` (without `pw_passwd`), `struct group`, `Dl_info`             | Their fields, with the names as text                                                                                                  |
| `struct rlimit`, `struct rusage`                                                                                | Their fields                                                                                                                          |
| `struct sigaction`                                                                                              | `sa_handler` as an address, and `sa_flags`                                                                                            |
| `struct iovec`, `struct msghdr`                                                                                 | Their fields, with the bytes of the buffers and the address of the peer                                                               |
| `struct pollfd`                                                                                                 | Its fields, `fd` as a [file descriptor](#file-descriptors)                                                                            |
| `struct addrinfo`, `struct hostent`, `struct servent`, `struct ifaddrs`, `struct linger`                        | Their fields, with family and socket type [by name](#constants-of-system-calls)                                                       |
| `struct sockaddr`, `struct sockaddr_in`, `struct sockaddr_in6`, `struct sockaddr_un`, `struct sockaddr_storage` | The address, see [Socket Addresses](#socket-addresses)                                                                                |
| Android: `struct sysinfo`, `struct dl_phdr_info`, `android_dlextinfo`                                           | Their fields                                                                                                                          |
| Android: `JNINativeMethod`                                                                                      | The name and signature of a Java method and the address of its native function, as `RegisterNatives` gets them                        |
| iOS: `struct mach_header_64`, `struct kinfo_proc`                                                               | Their fields. Of `struct kinfo_proc` only `kp_proc.p_flag`, `kp_proc.p_stat`, `kp_proc.p_pid`, `kp_proc.p_comm` and `kp_eproc.e_ppid` |

A struct only has the fields that are public and the same on every version of the platform, so some are left out.

```yaml
module: libreceiveStruct.so
hooks:
  - symbol: file_status
    params:
      - [const char *, path]
      - [struct stat *, out, { direction: out }]
```

[Known functions](./native-hook-declaration.md#known-functions) use them too, e.g. `stat` shows the `struct stat` it has written.

To show such a struct in another way, write only its settings into `types`. A struct with `fields` of the same name replaces the one of frooky:

```yaml
types:
  struct stat: { decoder: { fields: [[st_mode, mode, { decoder: hex }], st_size] } }    # { "mode": "0x21b6", "st_size": 0 }
```

Examples: Android [`08_structs.yaml`](./examples/android/native/03_decoders/08_structs.yaml) and [`09_known_structs.yaml`](./examples/android/native/03_decoders/09_known_structs.yaml), iOS [`08_structs.yaml`](./examples/ios/native/03_decoders/08_structs.yaml) and [`09_known_structs.yaml`](./examples/ios/native/03_decoders/09_known_structs.yaml).

## UTF-16 Strings

A pointer to `char16_t` or `UChar` is decoded as UTF-16 text, as is one to `jchar` on Android and to `unichar` or `UniChar` on iOS. For other types, e.g. `uint16_t *` or `void *`, use `decoder: utf16`. UTF-16 is used e.g. by JNI (`GetStringChars`, `NewString`), Binder, ICU and the SQLite functions with `16` in their name.

Without a `length`, the text ends at a 0 code unit. JNI strings have no terminator, so they need a `length`:

```yaml
module: libreceiveString.so
hooks:
  - symbol: receive_utf16
    params:
      - [const char16_t *, s, { slice: { length: len } }]
      - [int, len]
```

`length` counts what the pointer points to: code units for `char16_t *` or `uint16_t *`, bytes for `void *`, `char *` or `uint8_t *`, as in [`sqlite3_bind_text16`](https://sqlite.org/c3ref/bind_blob.html):

```yaml
module: libsqlite.so
hooks:
  - symbol: sqlite3_bind_text16
    params:
      - [sqlite3_stmt *, stmt]
      - [int, index]
      - [const void *, value, { decoder: utf16, slice: { length: n } }]
      - [int, n]
    returns: int
```

`maxLength` counts code units and never cuts a character that takes two of them, such as an emoji. `wchar_t` has 4 bytes on Android, so it isn't UTF-16.

See [`01_strings_and_buffers.yaml`](./examples/android/native/03_decoders/01_strings_and_buffers.yaml).

## File Descriptors

`decoder: fd` shows what an `int` file descriptor refers to, also each one of an `int[2]`. Sockets also have their family, type and addresses:

```json
{ "fd": 42, "path": "/data/user/0/org.example.app/files/token.txt" }
{ "fd": 57, "path": "socket:[123456]", "family": "AF_INET", "socketType": "SOCK_STREAM", "local": "10.0.2.16:41234", "peer": "192.0.2.1:443" }
```

- `local` and `peer` are `IP:port`, `[IPv6]:port` or the path of a Unix socket, which starts with `@` in Android's abstract namespace. They are `null` without an address, e.g. `peer` before `connect`.
- Other kinds only have a `path`, e.g. `pipe:[678]`.
- On iOS, the `path` of a socket and a pipe is `null`.
- `path` is also `null` for a negative or closed descriptor. Decode the one that `close` gets on entry, the default.

```yaml
module: libc.so
hooks:
  - symbol: read
    params:
      - [int, fd, { decoder: fd }]
      - [void *, buf, { direction: out, slice: { length: $ret }, decoder: string }]
      - [size_t, count]
    returns: ssize_t
```

See [`03_file_descriptors.yaml`](./examples/android/native/03_decoders/03_file_descriptors.yaml).

## Socket Addresses

A `struct sockaddr *` is decoded to its address: `"192.0.2.1:443"`, `"[::1]:443"` or the path of a Unix socket. Another family is shown by its number. A `slice` is optional and can only have a `length`. If the header only says `void *`, declare the parameter as a `struct sockaddr *` anyway. Known functions such as `connect` need no declaration.

```yaml
module: libfoo.so
hooks:
  - symbol: open_connection
    params:
      - [const struct sockaddr *, addr, { slice: { length: addrlen } }]
      - [socklen_t, addrlen]
```

See [`13_socket_addresses.yaml`](./examples/android/native/03_decoders/13_socket_addresses.yaml).

## Constants of System Calls

frooky knows the names and values of these constants. Give their name to [`bitmask` or `constant`](./decoders.md#constant-and-bitmask-decode-named-constants) instead of a map:

| `decoder`                    | For                                       | Example                              |
| ---------------------------- | ----------------------------------------- | ------------------------------------ |
| `{ bitmask: openFlags }`     | `flags` of `open`, `openat`               | `["O_WRONLY", "O_CREAT", "O_TRUNC"]` |
| `{ bitmask: mmapProt }`      | `prot` of `mmap`, `mprotect`              | `["PROT_READ", "PROT_EXEC"]`         |
| `{ bitmask: mmapFlags }`     | `flags` of `mmap`                         | `["MAP_PRIVATE", "MAP_ANONYMOUS"]`   |
| `{ bitmask: dlopenFlags }`   | `flags` of `dlopen`, `android_dlopen_ext` | `["RTLD_NOW", "RTLD_GLOBAL"]`        |
| `{ constant: socketDomain }` | `domain` of `socket` (one constant)       | `"AF_INET6"`                         |
| `{ bitmask: socketType }`    | `type` of `socket`                        | `["SOCK_STREAM", "SOCK_CLOEXEC"]`    |

The values are those of the platform and, on Android, of the app's architecture, as a few `O_*` flags differ between arm64 and x86_64. For iOS, see also [Apple's Enums](./decoders.md#ios-hooks-apples-enums).

```yaml
module: libc.so
hooks:
  - symbol: openat
    params:
      - [int, dirfd]
      - [const char *, path]
      - [int, flags, { decoder: { bitmask: openFlags } }]
      - [mode_t, mode]
    returns: [int, { decoder: fd }]
```

See [`04_constants_and_bitmasks.yaml`](./examples/android/native/03_decoders/04_constants_and_bitmasks.yaml).

## errno

Many C functions return `-1` or `NULL` on an error and set `errno` to the reason. `errno: true` on the return value adds it:

```yaml
module: libreceiveString.so
hooks:
  - symbol: delete_cache
    params:
      - [const char *, path]
    returns: [int, { errno: true }]
```

```json
"returnValue": { "type": "int", "value": -1, "errno": { "number": 2, "name": "ENOENT", "message": "No such file or directory" } }
```

- It is only added if the call failed, i.e. returned `-1`, `NULL` or `MAP_FAILED`. A `float` or `double` never has one.
- `name` is `null` for a number that frooky has no name for.
- It can be combined with a `decoder`, e.g. `returns: [int, { decoder: fd, errno: true }]`. [Known functions](./native-hook-declaration.md#known-functions) of libc have it without a declaration.
- Functions that return the error number, e.g. `pthread_create`, don't set `errno`. Name the numbers with a map, on Android e.g. `{ decoder: { constant: { OK: 0, EAGAIN: 11, EINVAL: 22 } } }`. On iOS, `EAGAIN` is 35.

This lists the failed calls:

```bash
jq -c 'select(.returnValue.errno)' output.ndjson
```

See [`05_errno.yaml`](./examples/android/native/03_decoders/05_errno.yaml).

## Return Values

The settings of a return value follow its type, see [Return Values](./hook-files.md#return-values):

```yaml
module: libc.so
hooks:
  - symbol: getenv
    params:
      - [const char *, name]
    returns: [char *, { maxLength: 5000 }]
```
