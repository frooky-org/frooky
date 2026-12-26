# Probes

Diagnostic tools for developers of frooky. The agent never uses them: they aren't in its build, frooky never reads their reports, and no test or CI workflow runs them. A developer runs them by hand.

**`ios/`, the Swift ABI probe,** shows in which registers and where in memory Swift really passes each kind of value. It calls functions of the iOS target app with values that it can recognize, and searches for them without the rules that frooky uses for its hooks. It is needed:

- before frooky supports a new kind of Swift value or function
- to check the rules with a new Xcode, iOS or Swift version
- when a Swift hook shows a wrong value, and it isn't clear whether the wrong register is read or the right one is decoded wrongly

It needs the iOS target app, in the iOS Simulator on a Mac or on an iPhone. How it works, its commands and its results are in [The Swift ABI Probe](../../../../docs/swift-abi/README.md#the-swift-abi-probe).
