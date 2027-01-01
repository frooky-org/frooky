# Known Functions

The C functions whose arguments and return values frooky decodes without a declaration. For each one, frooky has a **frooky signature:** the types of the C signature, and what the parameters and the return value mean, e.g. which one is an output and how long a buffer is. [Hook Declaration](./hook-declaration.md#known-functions) explains how to use them.

- **The list is a selection** of common functions, not the whole API of a library. [Declare](./hook-declaration.md#c-functions) any other function.
- **The functions of OpenSSL and SQLite are known in every module,** as many apps ship their own copy. So the list only has names that clearly belong to them, and e.g. no `SHA256`, as a library of the app can have a function of that name with other parameters. If a library of the app contains a copy without exporting its functions, hook these by their [offset](./hook-declaration.md#functions-that-arent-exported), and declare the `params` and `returns` yourself.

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
- [Core Foundation (iOS)](#core-foundation-ios)
- [Network framework (iOS)](#network-framework-ios)
- [How the Values Are Shown](#how-the-values-are-shown)

<!-- /TOC -->

## C library

Module: `libc.so` on Android, `libsystem_*.dylib` on iOS. Hook a function there and not in `libSystem.B.dylib`, which only re-exports it.

| Topic              | Functions                                                                                                                                                                                              |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Files              | `open`, `openat`, `creat`, `close`, `read`, `pread`, `readv`, `write`, `pwrite`, `writev`, `lseek`, `truncate`, `ftruncate`, `dup`, `dup2`, `poll`, `select`, `fcntl`, `ioctl`, `getxattr`, `setxattr` |
| Streams            | `fopen`, `fdopen`, `freopen`, `fputs`, `popen`, `fgets`, `fclose`, `getline`, `fread`, `fwrite`, `fscanf`, `sscanf`                                                                                    |
| Paths and metadata | `access`, `faccessat`, `stat`, `lstat`, `fstat`, `statvfs`, `readlink`, `readlinkat`, `realpath`, `chmod`, `fchmod`, `chown`, `fstatat`                                                                |
| Files and folders  | `unlink`, `unlinkat`, `remove`, `rename`, `renameat`, `link`, `symlink`, `mkdir`, `rmdir`, `chdir`, `opendir`, `readdir`, `mkstemp`                                                                    |
| Sockets            | `socket`, `connect`, `bind`, `listen`, `accept`, `shutdown`, `send`, `sendto`, `sendmsg`, `recv`, `recvfrom`, `recvmsg`, `getsockname`, `getpeername`, `getsockopt`, `setsockopt`                      |
| Network            | `getaddrinfo`, `gethostbyname`, `inet_pton`, `getifaddrs`, `inet_ntop`, `getnameinfo`                                                                                                                  |
| Text and memory    | `strcmp` ³, `strncmp` ³, `strcasecmp` ³, `strstr` ³, `memcmp` ³, `strlen` ³, `strcpy` ³, `strncpy` ³, `strcat` ³, `strtok` ³, `memcpy` ³, `memmove` ³                                                  |
| Random numbers     | `rand`, `srand`, `random`, `srandom`, `arc4random`, `arc4random_uniform`, `arc4random_buf`                                                                                                             |
| Time               | `gettimeofday`, `clock_gettime` ¹, `nanosleep`, `localtime`, `gmtime`                                                                                                                                  |
| System and users   | `uname`, `getuid`, `geteuid`, `getpwuid`, `getpwnam`, `getgrgid`, `getenv`, `setenv`, `unsetenv`, `getrlimit`, `setrlimit`, `getrusage`, `isatty`                                                      |
| Processes          | `execve`, `execv`, `execvp`, `execl`, `posix_spawn`, `posix_spawnp`, `system`, `fork`, `waitpid`, `getpid`, `getppid`, `exit`, `_exit`, `abort`, `pthread_create`                                      |
| Signals            | `kill`, `raise`, `sigaction`, `pthread_kill`                                                                                                                                                           |
| Memory             | `mmap` ², `munmap` ², `mprotect`                                                                                                                                                                       |

¹ Not with `--runtime v8`. ² frooky knows them, but never hooks them, see [Blocked Functions](./app-stability.md#blocked-functions). ³ Called thousands of times per second: add a [`callerFilter`](./event-filters.md#filter-by-caller) for the library of the app. With `--runtime v8`, hook few of them at once: `strlen`, `strcpy`, `strncpy`, `strcat` and `strtok` together crashed an app on Android 15.

## C library of Android

Module: `libc.so`

`ptrace`, `prctl`, `syscall`, `memfd_create`, `statfs`, `fstatfs`, `sysinfo`, `__system_property_get`, `__system_property_set`, `__system_property_find`, `__system_property_read_callback`, `inotify_add_watch`, `epoll_ctl`, `epoll_wait`, `accept4`, `sendfile`, `getrandom`, `getentropy`, `gettid`, `tgkill`, `process_vm_readv`, `process_vm_writev`, `__open_2`, `__openat_2`, `__read_chk`, `__write_chk`, `__readlink_chk`, `__fgets_chk`, `__sendto_chk`, `__recvfrom_chk`, and the `*64` names, e.g. `open64`

## C library of iOS

Module: `libsystem_*.dylib`

`ptrace`, `sysctl`, `sysctlbyname`, `statfs`, `fstatfs`, `sendfile`, `task_for_pid`, `task_get_exception_ports`, `vm_protect`

## Dynamic linker

Module: `libdl.so` on Android, `libdyld.dylib` on iOS

`dlsym`, `dladdr`, `dlclose`, `dlopen` (iOS), `dlopen_preflight` (iOS), `_dyld_register_func_for_add_image` (iOS), `_dyld_image_count` (iOS), `_dyld_get_image_name` (iOS), `android_dlopen_ext` (Android), `dl_iterate_phdr` (Android), `dlvsym` (Android)

## Log (Android)

Module: `liblog.so`

`__android_log_write`, `__android_log_buf_write`, `__android_log_print`, `__android_log_logd_logger`

- **`__android_log_logd_logger` gets every message** of the app with its whole text, also those of `android.util.Log` (Android 11 and later).
- **`__android_log_print` only shows the format,** e.g. `token %d`, as frooky can't read [optional arguments](./hook-declaration.md#c-functions).

## OpenSSL and BoringSSL

Module: any module

`SSL_read`, `SSL_write`, `SSL_peek`, `SSL_connect`, `SSL_do_handshake`, `SSL_set_fd`, `SSL_set_verify`, `SSL_CTX_set_verify`, `SSL_get_verify_result`, `SSL_CTX_load_verify_locations`, `SSL_CTX_use_certificate_file`, `SSL_CTX_use_certificate_chain_file`, `SSL_CTX_use_PrivateKey_file`, `SSL_CTX_set_cipher_list`, `SSL_set_cipher_list`, `SSL_set1_host`, `SSL_get_servername`, `SSL_get_version`, `SSL_CTX_set_cert_verify_callback`, `SSL_CTX_set_keylog_callback`, `SSL_CTX_set_info_callback`, `SSL_set_alpn_protos`, `SSL_CTX_set_alpn_protos`, `SSL_get_psk_identity`, `EVP_EncryptInit_ex`, `EVP_DecryptInit_ex`, `EVP_CipherInit_ex`, `EVP_EncryptUpdate`, `EVP_DecryptUpdate`, `EVP_CipherUpdate`, `EVP_EncryptFinal_ex`, `EVP_DecryptFinal_ex`, `EVP_DigestInit_ex`, `EVP_DigestUpdate`, `EVP_DigestFinal_ex`, `EVP_Digest`, `EVP_DigestSign`, `EVP_DigestVerify`, `EVP_DigestSignInit`, `EVP_DigestSignUpdate`, `EVP_DigestSignFinal`, `EVP_DigestVerifyInit`, `EVP_DigestVerifyUpdate`, `EVP_DigestVerifyFinal`, `EVP_CIPHER_CTX_ctrl`, `EVP_PKEY_sign`, `EVP_PKEY_verify`, `EVP_PKEY_encrypt`, `EVP_PKEY_decrypt`, `EVP_PKEY_derive`, `EVP_PKEY_keygen`, `EVP_BytesToKey`, `EVP_PBE_scrypt`, `PKCS5_PBKDF2_HMAC`

Only in BoringSSL: `SSL_set_tlsext_host_name`, `SSL_set_custom_verify`, `SSL_CTX_set_custom_verify`, `EVP_AEAD_CTX_init`, `EVP_AEAD_CTX_seal`, `EVP_AEAD_CTX_open`

Only in a module with a name like `libcrypto.so` (Android): `RAND_bytes`, `HMAC`, `HMAC_Init_ex`, `HMAC_Update`, `HMAC_Final`, `AES_set_encrypt_key`, `AES_set_decrypt_key`, `AES_encrypt`, `AES_decrypt`, `AES_cbc_encrypt`, `RSA_generate_key_ex`, `RSA_public_encrypt`, `RSA_private_decrypt`, `RSA_sign`, `RSA_verify`, `X509_verify_cert`

## SQLite

Module: any module

`sqlite3_open`, `sqlite3_open_v2`, `sqlite3_close`, `sqlite3_close_v2`, `sqlite3_exec`, `sqlite3_prepare_v2`, `sqlite3_prepare_v3`, `sqlite3_prepare16_v2`, `sqlite3_prepare16_v3`, `sqlite3_bind_text`, `sqlite3_bind_text16`, `sqlite3_bind_double`, `sqlite3_bind_int`, `sqlite3_bind_int64`, `sqlite3_bind_blob`, `sqlite3_bind_null`, `sqlite3_step`, `sqlite3_finalize`, `sqlite3_get_table`, `sqlite3_expanded_sql`, `sqlite3_column_name`, `sqlite3_column_bytes`, `sqlite3_column_blob`, `sqlite3_column_text`, `sqlite3_column_text16`, `sqlite3_column_int`, `sqlite3_column_int64`, `sqlite3_column_double`

## SQLCipher

Module: any module

`sqlite3_key`, `sqlite3_key_v2`, `sqlite3_rekey`, `sqlite3_rekey_v2`

## CommonCrypto (iOS)

Module: `libcommonCrypto.dylib`

`CCCrypt`, `CCCryptorCreate`, `CCCryptorCreateWithMode`, `CCCryptorUpdate`, `CCCryptorFinal`, `CCHmac`, `CCHmacInit`, `CCHmacUpdate`, `CCHmacFinal`, `CC_MD5`, `CC_SHA1`, `CC_SHA256`, `CC_SHA384`, `CC_SHA512`, `CC_SHA512_Init`, `CC_SHA512_Update`, `CC_SHA512_Final`, `CC_SHA256_Init`, `CC_SHA256_Update`, `CC_SHA256_Final`, `CC_MD5_Init`, `CC_MD5_Update`, `CC_MD5_Final`, `CC_SHA1_Init`, `CC_SHA1_Update`, `CC_SHA1_Final`, `CCKeyDerivationPBKDF`, `CCRandomGenerateBytes`

## Security framework (iOS)

Module: `Security`

`SecItemAdd`, `SecItemCopyMatching`, `SecItemUpdate`, `SecItemDelete`, `SecRandomCopyBytes`, `SecKeyCreateRandomKey`, `SecKeyCreateWithData`, `SecKeyCopyExternalRepresentation`, `SecKeyCreateSignature`, `SecKeyVerifySignature`, `SecKeyCreateEncryptedData`, `SecKeyCreateDecryptedData`, `SecTrustEvaluateWithError`, `SecTrustSetAnchorCertificates`, `SecTrustEvaluate`, `SecTrustEvaluateAsyncWithError`, `SecTrustGetTrustResult`, `SecTrustSetPolicies`, `SecPolicyCreateSSL`, `SecKeyCopyKeyExchangeResult`, `SecKeyCopyPublicKey`, `SecKeyGeneratePair`, `SecKeyRawSign`, `SecKeyRawVerify`, `SecKeyEncrypt`, `SecKeyDecrypt`, `SecPKCS12Import`, `SecTrustCopyCertificateChain`, `SecTrustSetExceptions`, `SecCertificateCopyData`, `SSLCreateContext`, `SSLSetSessionOption`, `SSLHandshake`, `SSLRead`, `SSLWrite`, `sec_protocol_options_set_verify_block`, `SecCertificateCreateWithData`, `SecAccessControlCreateWithFlags`

The dictionaries have the texts of Apple's constants and not their names, e.g. `pdmn` for `kSecAttrAccessible` and `ak` for `kSecAttrAccessibleWhenUnlocked`. An `argFilter` needs these texts too.

## Core Foundation (iOS)

Module: `CoreFoundation`

`CFPreferencesCopyAppValue`, `CFPreferencesSetAppValue`, `CFStreamCreatePairWithSocketToHost`, `CFReadStreamRead`, `CFWriteStreamWrite`

## Network framework (iOS)

Module: `libnetwork.dylib`

`nw_connection_create`, `nw_connection_send`

## How the Values Are Shown

Some values are shown as addresses: structs that aren't [known](./decoders/native.md#known-structs), and buffers whose size the call doesn't tell, e.g. `key` and `iv` of `EVP_EncryptInit_ex`, `userKey` of `AES_set_encrypt_key` or `macOut` of `CCHmac` and `CCHmacFinal`. `fread` and `fwrite` only show the address of the data too, as its length is the product of `size` and `nmemb`. To see such a buffer, declare the `params` of the function yourself, with the length that the algorithm needs, e.g. `[const unsigned char *, key, { slice: { length: 32 }, decoder: hex }]` for a key of AES-256. [Optional arguments](./hook-declaration.md#c-functions), such as `mode` of `open` or the third argument of `fcntl`, aren't recorded.

The bytes of keys and salts, e.g. `key` of `CCCrypt`, can look like text, so frooky shows them as hex, also with another `byteFormat` in the `settings`. To change that, declare the `params` of the function yourself. The `key` of the [SQLCipher](#sqlcipher) functions is usually a password, so it isn't always hex, but follows `byteFormat`.

On iOS, Core Foundation values such as `CFDictionaryRef` are decoded like [Objective-C objects](./decoders/objc.md).

Structs of the C library are decoded as their fields, e.g. `buf` of `stat` and `uname` after the call, the `struct pollfd` array of `poll` and the list that `getaddrinfo` returns in `res`, see [Known Structs](./decoders/native.md#known-structs).

With `-vv`, frooky logs which hooks it decodes as a known function. How the frooky signatures are made is described in [Under the Hood](./under-the-hood/native.md#known-functions).
