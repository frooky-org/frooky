# Known Functions

The C functions whose arguments and return values frooky decodes without a declaration. [Hook Declaration](./hook-declaration.md#known-functions) explains how to use them.

- **The list is a selection** of common functions, not the whole API of a library. [Declare](./hook-declaration.md#c-functions) any other function.
- **The functions of OpenSSL and SQLite are known in every module,** as many apps ship their own copy. So the list only has names that clearly belong to them, and e.g. no `SHA256` or `RAND_bytes`, as a library of the app can have a function of that name with other parameters.
- **Only an exported function is found by its name.** A library of the app can contain a copy of OpenSSL without exporting its functions: hook these by their [offset](./hook-declaration.md#functions-that-arent-exported), and declare the `params` and `returns` yourself.

<!-- TOC -->

- [C library](#c-library)
- [C library of Android](#c-library-of-android)
- [C library of iOS](#c-library-of-ios)
- [Dynamic linker](#dynamic-linker)
- [Log (Android)](#log-android)
- [OpenSSL and BoringSSL](#openssl-and-boringssl)
- [SQLite](#sqlite)
- [SQLCipher](#sqlcipher)
- [CommonCrypto (iOS)](#commoncrypto-ios)
- [Security framework (iOS)](#security-framework-ios)
- [How the Values Are Shown](#how-the-values-are-shown)

<!-- /TOC -->

## C library

Module: `libc.so` on Android, `libsystem_*.dylib` on iOS. Hook a function there and not in `libSystem.B.dylib`, which only re-exports it.

| Topic              | Functions                                                                                                                                             |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Files              | `open`, `openat`, `creat`, `close`, `read`, `pread`, `readv`, `write`, `pwrite`, `writev`, `lseek`, `truncate`, `ftruncate`, `dup`, `dup2`, `poll`    |
| Streams            | `fopen`, `fdopen`, `freopen`, `fputs`, `popen`                                                                                                        |
| Paths and metadata | `access`, `faccessat`, `stat`, `lstat`, `fstat`, `statvfs`, `readlink`, `readlinkat`, `realpath`, `chmod`, `fchmod`, `chown`                          |
| Files and folders  | `unlink`, `unlinkat`, `remove`, `rename`, `renameat`, `link`, `symlink`, `mkdir`, `rmdir`, `chdir`, `opendir`, `readdir`, `mkstemp`                   |
| Sockets            | `socket`, `connect`, `bind`, `listen`, `accept`, `shutdown`, `send`, `sendto`, `sendmsg`, `recv`, `recvfrom`, `recvmsg`, `getsockname`, `getpeername` |
| Network            | `getaddrinfo`, `gethostbyname`, `inet_pton`, `getifaddrs`                                                                                             |
| Time               | `gettimeofday`, `clock_gettime` ¹, `nanosleep`, `localtime`, `gmtime`                                                                                 |
| System and users   | `uname`, `getuid`, `getpwuid`, `getpwnam`, `getgrgid`, `getenv`, `setenv`, `unsetenv`, `getrlimit`, `setrlimit`, `getrusage`                          |
| Processes          | `execve`, `execv`, `execvp`, `system`, `fork`, `getpid`, `getppid`                                                                                    |
| Signals            | `kill`, `raise`, `sigaction`                                                                                                                          |
| Memory             | `mmap` ², `munmap` ², `mprotect`                                                                                                                      |

¹ Not with `--runtime v8`. ² frooky knows them, but never hooks them, see [Blocked Functions](./app-stability.md#blocked-functions).

## C library of Android

Module: `libc.so`

`ptrace`, `prctl`, `syscall`, `memfd_create`, `statfs`, `fstatfs`, `sysinfo`, `__system_property_get`, `__system_property_set`, `__system_property_find`, `__open_2`, `__openat_2`, `__read_chk`, `__write_chk`, `__readlink_chk`, `__sendto_chk`, `__recvfrom_chk`, and the `*64` names, e.g. `open64`

## C library of iOS

Module: `libsystem_*.dylib`

`ptrace`, `sysctl`, `sysctlbyname`, `posix_spawn`, `statfs`, `fstatfs`

## Dynamic linker

Module: `libdl.so` on Android, `libdyld.dylib` on iOS

`dlsym`, `dladdr`, `dlopen` (iOS), `android_dlopen_ext` (Android)

## Log (Android)

Module: `liblog.so`

`__android_log_write`, `__android_log_buf_write`

## OpenSSL and BoringSSL

Module: any module

`SSL_read`, `SSL_write`, `SSL_peek`, `SSL_connect`, `SSL_do_handshake`, `SSL_set_fd`, `SSL_set_verify`, `SSL_CTX_set_verify`, `SSL_get_verify_result`, `SSL_CTX_load_verify_locations`, `SSL_CTX_use_certificate_file`, `SSL_CTX_use_certificate_chain_file`, `SSL_CTX_use_PrivateKey_file`, `SSL_CTX_set_cipher_list`, `SSL_set_cipher_list`, `SSL_set1_host`, `SSL_get_servername`, `SSL_get_version`, `EVP_EncryptInit_ex`, `EVP_DecryptInit_ex`, `EVP_CipherInit_ex`, `EVP_EncryptUpdate`, `EVP_DecryptUpdate`, `EVP_CipherUpdate`, `EVP_EncryptFinal_ex`, `EVP_DecryptFinal_ex`, `EVP_DigestInit_ex`, `EVP_DigestUpdate`, `EVP_DigestFinal_ex`, `EVP_Digest`, `EVP_DigestSign`, `EVP_DigestVerify`, `EVP_PKEY_sign`, `EVP_PKEY_verify`, `EVP_PKEY_encrypt`, `EVP_PKEY_decrypt`, `EVP_PKEY_derive`, `EVP_PBE_scrypt`

## SQLite

Module: any module

`sqlite3_open`, `sqlite3_open_v2`, `sqlite3_close`, `sqlite3_close_v2`, `sqlite3_exec`, `sqlite3_prepare_v2`, `sqlite3_prepare_v3`, `sqlite3_prepare16_v2`, `sqlite3_prepare16_v3`, `sqlite3_bind_text`, `sqlite3_bind_text16`, `sqlite3_bind_double`, `sqlite3_bind_int`, `sqlite3_bind_int64`, `sqlite3_bind_blob`, `sqlite3_step`, `sqlite3_column_text`, `sqlite3_column_text16`, `sqlite3_column_int`, `sqlite3_column_int64`, `sqlite3_column_double`

## SQLCipher

Module: any module

`sqlite3_key`, `sqlite3_key_v2`, `sqlite3_rekey`, `sqlite3_rekey_v2`

## CommonCrypto (iOS)

Module: `libcommonCrypto.dylib`

`CCCrypt`, `CCCryptorCreate`, `CCCryptorCreateWithMode`, `CCCryptorUpdate`, `CCCryptorFinal`, `CCHmac`, `CCHmacInit`, `CCHmacUpdate`, `CC_MD5`, `CC_SHA1`, `CC_SHA256`, `CC_SHA384`, `CC_SHA512`, `CC_SHA256_Update`, `CCKeyDerivationPBKDF`, `CCRandomGenerateBytes`

## Security framework (iOS)

Module: `Security`

`SecItemAdd`, `SecItemCopyMatching`, `SecItemUpdate`, `SecItemDelete`, `SecRandomCopyBytes`, `SecKeyCreateRandomKey`, `SecKeyCreateWithData`, `SecKeyCopyExternalRepresentation`, `SecKeyCreateSignature`, `SecKeyVerifySignature`, `SecKeyCreateEncryptedData`, `SecKeyCreateDecryptedData`, `SecTrustEvaluateWithError`, `SecTrustSetAnchorCertificates`, `SecCertificateCreateWithData`, `SecAccessControlCreateWithFlags`

The dictionaries have the texts of Apple's constants and not their names, e.g. `pdmn` for `kSecAttrAccessible` and `ak` for `kSecAttrAccessibleWhenUnlocked`. An `argFilter` needs these texts too.

## How the Values Are Shown

Some values are shown as addresses: structs that aren't [known](./decoders/native.md#known-structs), and buffers whose size the call doesn't tell, e.g. `key` and `iv` of `EVP_EncryptInit_ex` or `macOut` of `CCHmac`. To see such a buffer, declare the `params` of the function yourself, with the length that the algorithm needs, e.g. `[const unsigned char *, key, { slice: { length: 32 }, decoder: hex }]` for a key of AES-256. [Optional arguments](./hook-declaration.md#c-functions), such as `mode` of `open`, aren't recorded.

The bytes of keys and salts, e.g. `key` of `CCCrypt`, can look like text, so frooky shows them as hex, also with another `byteFormat` in the `settings`. To change that, declare the `params` of the function yourself. The `key` of the [SQLCipher](#sqlcipher) functions is usually a password, so it isn't always hex, but follows `byteFormat`.

On iOS, Core Foundation values such as `CFDictionaryRef` are decoded like [Objective-C objects](./decoders/objc.md).

Structs of the C library are decoded as their fields, e.g. `buf` of `stat` and `uname` after the call, the `struct pollfd` array of `poll` and the list that `getaddrinfo` returns in `res`, see [Known Structs](./decoders/native.md#known-structs).

With `-vv`, frooky logs which hooks it decodes as a known function. How the list is made is described in [Under the Hood](./under-the-hood/native.md#known-functions).
