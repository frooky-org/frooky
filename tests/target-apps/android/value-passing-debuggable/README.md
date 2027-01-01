# Value Passing, Debuggable

The [`value-passing-java`](../value-passing-java/README.md) app as a debuggable build, like the one that a developer runs from Android Studio. `MastgTest.kt` is a link to the one of `value-passing-java`, so both apps run the same code.

The app id is `value_passing_debuggable.frooky.target.app`.

ART, the Java runtime of Android, treats a debuggable app differently:

- **The ID of a method** is a number, and not the address of its `ArtMethod`.
- **Less compiled code:** hooks also see calls of short methods that a normal app has compiled into their callers.

The agent tests run in it with `uv run scripts/devices.py test-agent --debuggable`. All other tests use `value-passing-java`, as the apps that frooky is used on mostly aren't debuggable.
