# YAML Parsing

The types in this folder describe the YAML of hook files. They allow short forms, which are quick to write but inconvenient to process. The `normalize*` functions turn them into one form, and the rest of the agent only works with that one.

## Forms

A method with its name alone, or as an object:

```yaml
hookCollections:
  - javaClass: android.security.AttestedKeyPair
    hooks:
      - $init
      - method: getKeyPair
```

A parameter with its type, with a name, or as an object:

```yaml
- module: libssl.so
  hooks:
    - symbol: EVP_EncryptInit_ex
      returns: int
      params:
        - EVP_CIPHER_CTX *
        - [const EVP_CIPHER *, type]
        - { type: ENGINE *, name: impl }
```

An entry of `types`, which `readTypes()` splits into what a name stands for (`definitions`) and how its values are decoded (`settings`):

```yaml
types:
  GLfloat: float
  GLenum: [unsigned int, { decoder: hex }]
  struct point: { fields: [[int, x], [int, y]] }
  com.example.Session: { decoder: { fields: [token, [isAdmin, admin]] } }
```

## The Normalized Form

The rest of the agent gets a `JavaHookDeclaration`, `ObjcHookDeclaration`, `SwiftHookDeclaration` or `NativeHookDeclaration` ([`../hook/hookDeclaration.ts`](../hook/hookDeclaration.ts)), with `Param` and `RetType` objects and complete settings, e.g.:

```typescript
{ type: "ENGINE *", name: "impl", direction: "in", settings: { maxDepth: 10, maxItems: 100, maxLength: 1000, maxBytesRead: 1048576, byteFormat: "auto" } }
```

The types in this folder don't reuse the normalized types, which require fields that hook files leave out.

## JSON Schema

`npm run build:jsonSchema` generates two schemas from these types:

- `docs/schema/frooky-config.schema.json`, which editors use for autocompletion
- `frooky/frooky-config.schema.json`, with which the Python host validates hook files before it connects to the device
