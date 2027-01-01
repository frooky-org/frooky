# Multiple Hooks on the Same Method or Function

Several hooks, also from different hook files, can hook the same method or function:

- **The method or function still runs once per call.** Each hook checks its own filters, and decodes the call with its own `params`, `returns` and `settings`, and the `types` of its hook file.
- **Hooks that record a call in exactly the same way share one event,** which lists their hook files in [`hookFiles`](./output.md#hookfiles). A hook that shows the call differently has its own event.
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
