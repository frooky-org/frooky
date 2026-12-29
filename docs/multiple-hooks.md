# Multiple Hooks on the Same Method or Function

Several hooks, also from different hook files, can hook the same method or function:

- **The method or function still runs once per call,** and every hook decodes and records the call once, with its own `params`, `returns` and `settings`, and the `types` of its hook file.
- **Hooks that record a call in exactly the same way** share one event, which lists their hook files in [`hookFiles`](./output.md#hookfiles). A hook that shows the call differently has its own event.
- **Each hook applies its own filters.** If one hook drops the call, the others still record it, and the event only lists their hook files.
- **Removing a hook,** e.g. with [watch mode](./cli.md#watch-mode), stops only its events. The method or function is restored once its last hook is gone, with [exceptions on iPhones without a jailbreak](./ios.md#features-that-work-differently).
- **An identical declaration in the same file** is only hooked once.
- **If several hooks [`set`](./set-values.md#where-set-applies) the same argument or return value,** the last one wins.
- **The events of one call** have the same [`objectId`](./output.md#objectid). Some calls have none, e.g. those of static methods and native functions.
- **Two native symbols can be the same function,** e.g. `memcpy` and `memmove` in some libcs. Hooking both records each call twice, and frooky warns.

## In One Hook File

A general and a specific hook can record the same call:

```yaml
hookCollections:
  - javaClass: javax.crypto.Cipher
    hooks:
      - init
      - method: init
        params:
          - [int, opmode, { decoder: { constant: { names: "*_MODE" } } }]
          - [java.security.Key, key]
```

A call of `init(int, Key)` produces two events, one with the raw `opmode` (`1`) and one with its name (`"ENCRYPT_MODE"`). Calls of other overloads produce one.

## In Several Hook Files

Two hook files in the same run can hook the same method with different `types`, e.g. one to follow a key by its [`objectId`](./decoders/settings.md#objectid-follow-an-object) and one to inspect its properties:

```yaml
# follow-keys.yaml
metadata:
  id: follow-keys

types:
  java.security.PrivateKey: { decoder: string, objectId: true }

hookCollections:
  - javaClass: java.security.Signature
    hooks:
      - initSign
```

```yaml
# inspect-keys.yaml
metadata:
  id: inspect-keys

hookCollections:
  - javaClass: java.security.Signature
    hooks:
      - initSign
```

A call of `initSign` runs each file's decoder once on the `PrivateKey` and writes two `call` events: one with `"hookFiles": ["follow-keys"]` and the key's `objectId`, and one with `"hookFiles": ["inspect-keys"]` and its properties. If the argument is `null`, both hooks record the same content and share one event with `"hookFiles": ["follow-keys", "inspect-keys"]`.

Examples: [Java](./examples/android/java/07_multiple_hooks/), [native](./examples/android/native/07_multiple_hooks/), [Objective-C](./examples/ios/objc/07_multiple_hooks/), [Swift](./examples/ios/swift/07_multiple_hooks/)
