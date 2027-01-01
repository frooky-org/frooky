# Value Passing, Release

The [`value-passing-java`](../value-passing-java/README.md) app, built like an app on Google Play: the release build type (`app.mk`), shrunk, optimized and renamed by [R8](https://developer.android.com/topic/performance/app-optimization/enable-app-optimization), and without unused resources. `MastgTest.kt` is a link to the one of `value-passing-java`, so both apps run the same code. Only the signature is the one of a debug build.

The app id is `value_passing_release.frooky.target.app`.

R8 changes what a hook finds:

- **Classes have other names,** also those of Kotlin and AndroidX, e.g. `zn` for `kotlin.coroutines.Continuation`. The names can change with each build. `build/app/build/outputs/mapping/release/mapping.txt` lists them.
- **Short methods are copied into their callers,** and what the app doesn't use is gone, e.g. all fields of `Session`.
- **`MastgTest` keeps its name and its methods** (`proguard-rules.pro`), so that a hook file can name them.

The integration tests in `tests/host/integration/android/test_release_app.py` check what frooky records in such an app. The examples and the agent tests use `value-passing-java`, as some of them need the original names.
