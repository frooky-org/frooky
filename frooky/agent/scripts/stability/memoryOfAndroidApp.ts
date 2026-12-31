import Java from "frida-java-bridge";

// In bytes, without what nothing refers to any more.
export function memoryOfAndroidApp(): { native: number; java: number } {
  let memory = { native: 0, java: 0 };
  Java.vm.perform(() => {
    const runtime = Java.use("java.lang.Runtime").getRuntime();
    runtime.gc();
    memory = {
      native: Number(Java.use("android.os.Debug").getNativeHeapAllocatedSize()),
      java: Number(runtime.totalMemory()) - Number(runtime.freeMemory()),
    };
  });
  return memory;
}
