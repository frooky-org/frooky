# Decoders for Native Hooks

What is special about the values in hooks of C and C++ functions. What all languages share is in [Decoders](./README.md).

<!-- TOC -->

- [The Declared Type Decides](#the-declared-type-decides)
- [Pointers and Arrays](#pointers-and-arrays)
- [Known Types](#known-types)
  - [Known Structs](#known-structs)
- [Structs](#structs)
  - [Structs With Unknown Fields](#structs-with-unknown-fields)
  - [Structs as C Text](#structs-as-c-text)
- [Return Values](#return-values)

<!-- /TOC -->

## The Declared Type Decides

A value of C has no type at runtime, it is only a number or an address. So **the type that you write in `params` decides** how frooky decodes it. This is the same pointer, declared in different ways:

| Declared as                               | In the event                                  |
| ----------------------------------------- | --------------------------------------------- |
| `void *`                                  | `"0x7dd2d864b2a3"`, its address               |
| `char *`                                  | `"Hello frooky"`, the text up to the NUL byte |
| `[void *, buf, { slice: { length: 5 } }]` | `"Hello"`, 5 bytes as text or hex             |
| `uint8_t *`                               | `72`, one number                              |

Write the type as in the declaration of the function. You can leave out all types for [known functions](../hook-declaration.md#known-functions), e.g. `open` or `SSL_write`.

- **frooky skips a hook with a type that it doesn't know,** as a wrong guess can also make the values after it wrong. Say in [`types`](./README.md#types-decode-all-values-of-a-type) what the name stands for, e.g. `GLfloat: float`, as in [`06_own_type_names.yaml`](../examples/android/native/03_decoders/06_own_type_names.yaml). The entry also applies to pointers and arrays, e.g. a `GLfloat *`. A pointer to an unknown type is fine, e.g. `SSL *`: you see its address.
- **A struct passed or returned by value** can't be decoded, only a pointer to it. Leave out this parameter and all after it, or the `returns`. In an x86_64 emulator, a function that returns a struct of more than 16 bytes also has a hidden first parameter: declare it as a `void *`, or all arguments are shifted by one.
- **An object of a C++ class,** e.g. a `const std::string &`, is shown by its address, as frooky has no decoder for it. If the library has one, hook a function that gets the text as a `const char *`.

## Pointers and Arrays

| Declared as                                                                                 | Decoded as                                                                                                 |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `int *`, in C++ also `int &`                                                                | One number                                                                                                 |
| `char *`, `unsigned char *`                                                                 | The text up to the NUL byte. Binary data needs a `slice`, or it ends at the first NUL byte                 |
| `char16_t *`, `jchar *`                                                                     | The same as [UTF-16](./named-decoders.md#utf16-decode-utf-16-text)                                         |
| `int *`, `char **` with a [`slice`](./settings.md#slice-decode-only-the-part-with-the-data) | A list, e.g. `[3, 1, 4]` or `["alpha", "beta"]`                                                            |
| `void *`, `uint8_t *` with a `slice`                                                        | The bytes as text or hex, see [`byteFormat`](./settings.md#byteformat-choose-how-byte-buffers-are-decoded) |
| `int[4]`, `uint8_t[16]`                                                                     | A list, or the bytes as text or hex. An array needs no `slice`, as its type has the length                 |
| `void *`, `SSL *`, `FILE *`                                                                 | The address. So has a pointer to a function, e.g. a callback                                               |

```yaml
module: libreceiveFundamentalReference.so
hooks:
  - symbol: count_chars
    params:
      - [const char **, strings, { slice: { length: count } }] # ["alpha", "beta", "gamma"]
      - [int, count]
```

The `length` counts what the pointer points to, for a `void *` the bytes. In a list of numbers, a [named decoder](./named-decoders.md) such as `constant` or `fd` decodes each number, while `string`, `hex`, `base64` and `sha256` read the whole list as one buffer. In a list of pointers, e.g. a `char **`, they decode each element.

See [`02_pointers_and_arrays.yaml`](../examples/android/native/03_decoders/02_pointers_and_arrays.yaml).

## Known Types

frooky knows the basic types of C, many type names of POSIX, JNI and Apple, and common structs. For example:

| Type                                                        | Decoded as                                                   |
| ----------------------------------------------------------- | ------------------------------------------------------------ |
| `pid_t`, `mode_t`, `jint`, `NSInteger`                      | A number                                                     |
| `struct stat *`, `struct tm *`                              | Its fields                                                   |
| `struct sockaddr *`                                         | The address: `"192.0.2.1:443"`                               |
| `jstring`, `jbyteArray` (Android)                           | Its text or bytes, as in Java                                |
| `CFStringRef`, `CFDictionaryRef`, `SecCertificateRef` (iOS) | The object, as in [Objective-C hooks](./objc.md#known-types) |
| `[LAPolicy, policy]` and other enums of Apple's (iOS)       | The [name](./named-decoders.md#ios-hooks-apples-enums)       |

All type names are in [`androidNativeRegistry.ts`](../../frooky/agent/src/android/native/decoders/framework/androidNativeRegistry.ts) and [`iosNativeRegistry.ts`](../../frooky/agent/src/ios/native/decoders/framework/iosNativeRegistry.ts).

- **On iOS,** every name like `CF...Ref` or `Sec...Ref` works. Declare another object of Core Foundation in `types`, e.g. `CGImageRef: CFTypeRef`.
- **Other objects** are addresses, e.g. a `jobject`, an `id` or an `NSString *`. [`objectId: true`](./settings.md#objectid-follow-an-object) shows the class of a `jobject` or an `id`. For an `NSString *`, declare `CFStringRef` instead.
- **A socket address** is sometimes only a `void *` in a header. Declare it as a `struct sockaddr *` anyway, and you see e.g. `"192.0.2.1:443"`, `"[::1]:443"` or the path of a Unix socket, see [`13_socket_addresses.yaml`](../examples/android/native/03_decoders/13_socket_addresses.yaml).
- **`in_port_t` and `in_addr_t`** are in network byte order, as in C: port 443 is `47873`.

### Known Structs

frooky decodes these structs without an entry in `types`:

| On              | Structs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Android and iOS | `struct addrinfo`, `struct dirent`, `Dl_info`, `struct flock`, `struct group`, `struct hostent`, `struct ifaddrs`, `struct iovec`, `struct itimerval`, `struct linger`, `struct msghdr`, `struct passwd`, `struct pollfd`, `struct rlimit`, `struct rusage`, `struct servent`, `struct sigaction`, `struct sockaddr`, `struct sockaddr_in`, `struct sockaddr_in6`, `struct sockaddr_storage`, `struct sockaddr_un`, `struct stat`, `struct statfs`, `struct statvfs`, `struct timespec`, `struct timeval`, `struct tm`, `struct tms`, `struct utimbuf`, `struct utsname` |
| Android         | `android_dlextinfo`, `struct dl_phdr_info`, `JNINativeMethod`, `struct sysinfo`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| iOS             | `struct kinfo_proc`, `struct mach_header_64`, and of Apple's frameworks `CATransform3D`, `CGAffineTransform`, `CGPoint`, `CGRect`, `CGSize`, `CGVector`, `CLLocationCoordinate2D`, `NSDirectionalEdgeInsets`, `NSRange`, `UIEdgeInsets`, `UIOffset`                                                                                                                                                                                                                                                                                                                      |

[`structs.yaml`](../../scripts/native_functions/structs.yaml) has the fields that the event shows. For example:

```yaml
module: libc.so
hooks:
  - symbol: utime
    params:
      - [const char *, path]
      - [const struct utimbuf *, times] # { "actime": 1000000000, "modtime": 1000000000 }
    returns: int
```

To see only some fields, or to decode them in another way, write the settings into `types`:

```yaml
types:
  struct stat: { decoder: { fields: [[st_mode, mode, { decoder: hex }], st_size] } } # { "mode": "0x21b6", "st_size": 0 }
```

If you need a field that frooky leaves out, declare the whole struct with its [`fields`](#structs). Your struct then replaces the one of frooky.

Examples: [Android](../examples/android/native/03_decoders/09_known_structs.yaml), [iOS](../examples/ios/native/03_decoders/09_known_structs.yaml)

## Structs

frooky can't know the structs of an app or a library. Declare their fields in `types`, in the order of the C declaration. Each one is written like a parameter:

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

- **frooky calculates where each field is,** as a C compiler does. So it needs all fields, or an [`offset`](#structs-with-unknown-fields).
- **A field can have settings,** e.g. a `decoder` or a `slice`. A name in `slice` is another field of the struct, an integer or a pointer to one.
- **To see only some fields,** add a `decoder` next to `fields`: `decoder: { fields: [version, label] }`.
- **A list of structs** is a `struct point *` with a `slice`.
- **Not supported:** unions, bit fields and packed structs. Leave out a union or a bit field, and give the next field an `offset`. In a packed struct, give every field one.
- **If frooky can't read what a field points to,** you see the address in the field. If it can't read the struct, or doesn't know the type of a field, you see the address of the struct. The log says why.

Examples: [Android](../examples/android/native/03_decoders/08_structs.yaml), [iOS](../examples/ios/native/03_decoders/08_structs.yaml)

### Structs With Unknown Fields

If you only know some fields, e.g. from reverse engineering, say where they are. `offset` is in bytes from the start of the struct:

```yaml
types:
  struct session:
    size: 64
    fields:
      - [const char *, user, { offset: 24 }]
      - [uint32_t, id]
```

In memory, this struct looks like this:

```text
offset
   0  ┌────────────────────────┐
      │ unknown       24 bytes │
  24  ├────────────────────────┤ ← offset: 24
      │ user           8 bytes │   const char *
  32  ├────────────────────────┤ ← no offset: directly after `user`
      │ id             4 bytes │   uint32_t
  36  ├────────────────────────┤
      │ unknown       28 bytes │
  64  └────────────────────────┘ ← size: 64
```

A field without an `offset` follows the one before it. You only need the `size` of the struct for a list of them, or if it is inside another struct.

### Structs as C Text

You can also copy a struct from a header, or from a decompiler such as Ghidra or IDA:

```yaml
types:
  u32: unsigned int
  struct report: |
    struct report {
        uint8_t version;
        const uint8_t *payload;
        u32 payload_len;
        char label[12];
    };
```

- **Names that frooky doesn't know,** such as `u32` or `undefined4`, need an entry of their own.
- **C text can't have a `slice` or a `decoder`.** Write the struct with `fields` if you need them.
- **Not supported:** a struct or union that is declared inside the struct, a macro as the length of an array, and lines such as `#ifdef`.

See [`10_structs_from_c.yaml`](../examples/android/native/03_decoders/10_structs_from_c.yaml).

## Return Values

`returns` can't have a `slice`. For a buffer of a fixed length, give the type a name in `types`:

```yaml
types:
  uuid_t: [unsigned char *, { decoder: hex, slice: { length: 16 } }]

hookCollections:
  - module: libfoo.so
    hooks:
      - symbol: session_id
        returns: uuid_t
```
