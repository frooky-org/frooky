# Value Passing Native

The app passes values of many types to C functions through JNI, which return them unchanged.

For the examples in `docs/examples/android/native/`, the libraries also have:

- `get_secret`, which writes into an output buffer, and `send_message`, which takes a buffer without a terminator
- `receive_base64`, which takes base64 text with its length, once text and once a key
- `track_event`, called both directly by the JNI method and through `sdk_flush`, for stack traces and stack trace filters
- `read_status`, which opens `/proc/self/status` through libc
- `count_args`, which takes a NULL-terminated `argv`
- `open_log`, `open_socket` and `write_log`, which open `/dev/null` and a UDP socket and write to both, for file descriptors and `open`/`socket` flags
- `report_load_stage` in `libloadStage.so`, called from `libloadTime.so`'s constructor and from its `JNI_OnLoad` while it loads. The app loads `libloadStage.so` first, so a hook on it is installed before these calls
- `limit_temperature`, whose parameters have the library's own type names `temperature_t` (a `float`) and `sensor_id_t`, for `types`
- `set_log_level`, `set_permissions` and `map_page`, which take an enum, a bitmask and `mmap` flags
- `send_report`, `first_point`, `read_point` and `count_sessions` in `libreceiveStruct.so`, which take, return and fill the library's own structs `struct report`, `struct point` and `struct session`, for structs in `types`. `set_timeout` and `file_status` take a `struct timeval` and fill a `struct stat` of the C library
- `Java_..._loginJNI` and `Java_..._sessionTokenJNI` in `libreceiveJava.so`: a native method that gets a `String` (`"admin"`) and a `byte[]` (`"s3cr3t"`), and one that returns a `String` (`"frooky-session-token"`)
- `parse_port`, `read_config`, `port_or_default` and `count_down` in `libthrowError.so`, in C++: `parse_port` throws, `read_config` lets the exception pass and `port_or_default` catches it. It leaves `count_down` 4 times. The library has the C++ runtime in itself, as many apps do
- `queryDatabase()` in `MastgTest.kt`: a query of an in-memory database with a text argument (`"Hello SQLite"`), which Android passes to `sqlite3_bind_text16` of `libsqlite.so`
- `Java_..._callPlatformApisJNI` in `libplatformApis.so`: calls functions of the C library as other apps do. It writes, reads, renames and deletes a file of the app, changes its date, sends two datagrams to `127.0.0.1`, resolves `localhost` and starts a program that doesn't exist. It also has the checks of many apps:
  - `is_in_folder` resolves a path with `..` through `realpath`
  - `is_rooted` looks for the files of root apps with `access`, and reads `ro.debuggable` and `ro.secure`
  - `is_debugged` reads its `TracerPid` with `getline`
  - `look_around` asks for the kernel (`uname`), its SELinux context (`fgets`) and two folders (`scandir`), one of which it can't read
  - `log_token` writes a secret into the log
- `Java_..._openAssetJNI` in `libplatformApis.so` and `openAssets()` in `MastgTest.kt`: a Java and a native call on the same `AssetManager`
- `encrypt()`, `signMessage()`, `sendOverTls()` and `useOpenGl()` in `MastgTest.kt`: AES, random bytes and an HMAC in `libcrypto.so`, a TLS connection in memory with a self-signed certificate (`GET /?token=abc123`) in `libssl.so`, and the renderer and clear color in `libGLESv2.so`
- `startup_step` in `libstartupFactory.so`, `libstartupApplication.so` and `libstartupProvider.so`, built from `cpp/startupStage.c`. Each library calls it and libc's `getenv` from its constructor and from its `JNI_OnLoad`. The app loads them at three stages of its startup (`MastgTest.kt`, `AndroidManifest.xml`), and only a hook with `installEarly: true` records the calls of the first one:
  1. its component factory `StartupComponentFactory`, which Android creates before `targetReady`
  2. the static initializer of its `Application` class `StartupApplication`
  3. `StartupProvider.onCreate()`

For the benchmarks in `frooky/agent/scripts/benchmarks/`, `receive_request` in `libbenchmark.so` and `Benchmark.receive()` take a number, an object and a buffer, and work for 1 µs. `call_receive_request` and `Benchmark.callReceive()` call them in a loop. `Benchmark.callReceiveLater()` does the same with the `suspend` function `receiveLater()`, for the stability tests. Nothing in the app calls them.

The integration tests wait for the lines that `mastgTest()` logs, see [The Log of an App](../../README.md#the-log-of-an-app).
