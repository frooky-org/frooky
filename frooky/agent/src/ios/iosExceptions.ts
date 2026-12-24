import { unwoundCalls } from "../shared/hook/unwoundCalls";
import { logger } from "../shared/logger";
import { cppExceptionText } from "../shared/native/cppException";
import { exceptionText } from "./objc/decoders/helpers/objcObjects";

// Tells `unwoundCalls` of the exceptions of Objective-C and C++.

export type ThrowSource = "interceptor" | "preprocessor";

let stopWatching: (() => void) | undefined;

export function watchExceptions(source: ThrowSource = Process.codeSigningPolicy === "required" ? "preprocessor" : "interceptor"): void {
  if (stopWatching) return;
  stopWatching = () => {};
  try {
    stopWatching = source === "interceptor" ? attach() : setPreprocessor();
  } catch (e) {
    logger.warn(`frooky doesn't record the calls that an exception leaves: ${e}`);
  }
}

export function unwatchExceptions(): void {
  stopWatching?.();
  stopWatching = undefined;
}

// `@throw` calls __cxa_throw() too, with a struct of the object and its type information.
const isObjcThrow = (thrown: NativePointer, typeInfo: NativePointer): boolean => typeInfo.equals(thrown.add(Process.pointerSize));

function attach(): () => void {
  // Those of libobjc call these three of C++.
  const listeners = [
    attachTo("__cxa_throw", ([thrown, typeInfo], sp) =>
      unwoundCalls.onThrow(sp, () => (isObjcThrow(thrown, typeInfo) ? exceptionText(thrown.readPointer()) : cppExceptionText(thrown, typeInfo))),
    ),
    attachTo("__cxa_begin_catch", (_args, sp) => unwoundCalls.onCatch(sp, true)),
    attachTo("__cxa_rethrow", (_args, sp) => unwoundCalls.onCatch(sp, false)),
  ];
  return () => listeners.forEach((listener) => listener.detach());
}

function attachTo(name: string, onEnter: (args: NativePointer[], sp: NativePointer) => void): InvocationListener {
  return Interceptor.attach(Module.getGlobalExportByName(name), {
    onEnter(args) {
      onEnter([args[0], args[1]], this.context.sp);
    },
  });
}

// For an iPhone without a jailbreak, where the Interceptor can't hook a function of iOS. Foundation has set a preprocessor
// already, which writes the stack trace into the exception. C++ has nothing like it.
function setPreprocessor(): () => void {
  const set = new NativeFunction(Module.getGlobalExportByName("objc_setExceptionPreprocessor"), "pointer", ["pointer"]);
  let next: ((thrown: NativePointer) => NativePointer) | undefined;
  const preprocessor = new NativeCallback(
    function (this: CallbackContext, thrown: NativePointer): NativePointer {
      unwoundCalls.onThrow(this.context.sp, () => exceptionText(thrown));
      return next ? next(thrown) : thrown;
    },
    "pointer",
    ["pointer"],
  );
  const previous = set(preprocessor);
  if (!previous.isNull()) next = new NativeFunction(previous, "pointer", ["pointer"]);
  return () => {
    const current = set(previous);
    if (current.equals(preprocessor)) return;
    set(current);
    logger.warn("The app has set its own preprocessor of Objective-C exceptions, so it may crash if it throws one after frooky detaches");
  };
}
