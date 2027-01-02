# Objective-C Hooks (iOS)

An `objcClass` collection hooks methods of one Objective-C class, or of every class that matches a pattern. frooky reads the parameter and return types from the method's type encoding, so a selector alone is a complete hook.

```yaml
hookCollections:
  # Docs: https://developer.apple.com/documentation/foundation/userdefaults/set(_:forkey:)-8ab6d?language=objc
  - objcClass: NSUserDefaults
    settings:
      callerFilter: { startsWith: MyApp }
    hooks:
      - "-setObject:forKey:" # short form
      - ["-stringForKey:", { maxLength: 64 }] # short form with settings

  # Docs: https://developer.apple.com/documentation/localauthentication/lacontext/canevaluatepolicy(_:error:)?language=objc
  - objcClass: LAContext
    hooks:
      - method: "-canEvaluatePolicy:error:" # long form
        params:
          - [LAPolicy, policy]
          - [NSError **, error, { direction: out }]
```

## Classes and Methods

- **A method is its selector as in Apple's documentation, in quotes:** `"-setObject:forKey:"` for an instance method, `"+URLWithString:"` for a class method. Without `-` or `+`, frooky hooks both if the class implements both, and an inherited instance method before a class method. Use the Objective-C page of Apple's documentation (`?language=objc`), also for an app written in Swift.
- **A hook is on the closest code of the method:** that of the named class, or of the next superclass that has it. It records every call that runs this code, also on objects of a subclass that inherits it: `objectClass` in the event is then the class of the object.
- **A subclass that overrides the method** isn't hooked, unless `includeSubclasses: true` is next to `objcClass`, e.g. for `"-viewDidLoad"` of `UIViewController`. If you know the names of the app's classes, use a pattern instead, e.g. `objcClass: "*MyApp*"`.
- **`objcClass` can be a protocol,** e.g. `NSURLSessionDelegate` with `"-URLSession:didReceiveChallenge:completionHandler:"`. It stands for every class that implements it, also a Swift class, whose name you don't have to know: prefer it for a delegate. The event has it as `objectClass`. Use the name of Objective-C (`NSURLSessionDelegate`, not `URLSessionDelegate`), and no `*`. The class has to declare the protocol. It works in a stripped app too.
- **A `*` in `objcClass` or in the selector matches any characters**, e.g. `NSURLSession*` with `"-dataTask*"`, also in inherited methods. It leaves out the methods of `NSObject` and the private ones (`_...`) of superclasses: use their exact selector.
- **An inherited method** is only recorded for the named class and its subclasses.
- **The abstract classes of Apple are hooked with all their subclasses,** e.g. `NSData`, `NSString`, `NSArray` or `NSFileHandle`, as their objects are always of a private subclass, e.g. `__NSCFData`. So name the public class: the event has it as `objcClass`, and the private one as `objectClass`. frooky doesn't recognize all of them: if a hook on a class of iOS records nothing, e.g. on `UIPasteboard`, `CNContactStore` or `NSCoder`, add `includeSubclasses: true`.
- **The tasks of an `NSURLSession`** are objects of `NSURLSessionTask`, and not of `NSURLSessionDataTask` as Apple's documentation says. So hook `"-resume"` on `NSURLSessionTask`.
- **Each method with code of its own needs a hook,** and frooky warns above 100 for one line. Avoid `"*"` on a class with many methods, e.g. `UIView`.
- **A Swift class derived from `NSObject` is an Objective-C class too**, named `<Module>.<Class>`, e.g. `MyApp.Session`, with its `@objc` methods. This also works in a stripped app. Only calls through the Objective-C runtime are recorded, e.g. from `NotificationCenter` or a selector: Swift code calls the Swift implementation directly, unless the method is `@objc dynamic`.

## Parameters and Return Values

- **`params` only names the arguments and sets their settings.** It selects nothing, so names cost no overloads. There must be one per argument, i.e. one for each colon of the selector; otherwise frooky rejects the hook file.
- **Write the method's own types**: `[NSString *, path]`, `[BOOL, atomically]`, `[NSError **, error, { direction: out }]`. A block is declared as in the header, in quotes, or as `block`, e.g. `[block, reply]`: what is passed to it when it is called isn't recorded.
- **`returns` only takes settings**, e.g. `returns: { decoder: string }`.
- **Objects are decoded by their runtime class:** `NSString` as text, `NSData` as text or hex, `NSNumber` as a number, `NSArray` and `NSDictionary` with their elements, `NSURL` as its absolute string, `NSDate` in ISO 8601, any other object as its `-description` or, if its class has none of its own, by its class and address. `decoder: fields` shows its fields, e.g. `_token`. This includes the fields of a class written in Swift, decoded as in a Swift hook.
- **C values** (`int`, `BOOL`, `NSInteger`, `const char *`, ...) are decoded like native values, so `slice` and the native decoders work, see [native.md](./native.md).
- **An enum of Apple's is shown by name if the parameter declares its type**, e.g. `[LAPolicy, policy]` as `"LAPolicyDeviceOwnerAuthenticationWithBiometrics"`. To get the number, declare the integer type that the enum has in the SDK, e.g. `NSInteger` for `LAPolicy`.
- **`decoder` for an object:** `string` (its `-description`), `fields` or `{ fields: [_token, _user] }`, `hex`, `base64`, or `sha256`. `constant` and `bitmask` only decode integers and an `NSNumber`. On a collection, `hex`, `sha256`, `constant` and `bitmask` apply to its elements. `{ call: [HTTPMethod, URL] }` shows what methods without arguments return, including protocol getters forwarded at runtime (such as `UITextInputTraits` on `UITextField` and `UITextView`, skipping unimplemented `@optional` methods). It runs code of the app, so prefer `fields`.
- **All objects of a class alike:** an entry in `types` at the top of the file, e.g. `NSData: { decoder: hex }`, without the `*`.
- **A union, a bit field, a vector or a C++ class passed by value** isn't decoded, nor are the arguments after it. Variadic methods (e.g. `+stringWithFormat:`) only have their fixed arguments.

## Timing and Filters

- **Loaded classes are hooked right away**, in a suspended app before it is resumed. A class that loads later is `waiting` and is hooked shortly after its module loads, so the first calls can be missed.
- **`callerFilter`** compares the module that sends the message, e.g. `{ startsWith: MyApp }` for the app's own code. A call from inside a framework has that framework as its caller, so a method the app only reaches through a framework isn't recorded with this filter.
- **Stack traces:** only `nativeStackTrace`. It names Objective-C frames by their symbols, e.g. `-[NSURLSession dataTaskWithRequest:]`. `javaStackTrace` and `installEarly` are only for Android.
- **An iPhone without a jailbreak** has limits: `callerFilter` is slower, and some of Apple's methods can't be hooked, see [frooky on iOS](https://github.com/frooky-org/frooky/blob/main/docs/ios.md#limits-without-a-jailbreak).

More: [Hook Declaration](https://github.com/frooky-org/frooky/blob/main/docs/hook-declaration.md#objective-c-hooks), [Decoders for Objective-C Hooks](https://github.com/frooky-org/frooky/blob/main/docs/decoders/objc.md), [examples](https://github.com/frooky-org/frooky/tree/main/docs/examples/ios/objc).
