# Self Terminating (iOS)

The app ends itself, like an app that detected tampering. It detects nothing: its checks always fail. The integration tests use it to check that scripts loaded with `-l` can keep an app alive while frooky records its hooks, and that frooky reports which call ended the app.

| Stage                  | Check                          | Ends the app with         |
| ---------------------- | ------------------------------ | ------------------------- |
| Before `main()` ¹      | `is_tampered()`                | `kill(getpid(), SIGKILL)` |
| When it has launched ¹ | `-[MastgSelfCheck isTampered]` | `exit(1)`                 |
| When you press "Start" | None                           | `kill(getpid(), SIGKILL)` |
| After that `kill()`    | `-[MastgSelfCheck isTampered]` | `exit(1)`                 |

¹ Only in a build with Frida Gadget (`--gadget`), which is the only one that links `SelfCheck.m`. Without Gadget, frooky can't hook the app before these checks, so it would always be gone.

The app id is `self_terminating.frooky.target.app`.

With Gadget, the app waits before its own code until frooky has installed its hooks, as `app.mk` sets Gadget's `on_load` to `wait`. Connect as in [Apps That Wait for frooky](../../../../docs/ios.md#apps-that-wait-for-frooky).

Don't add real detection or anti-tampering techniques: bypassing them is the job of a user's script, not of frooky.
