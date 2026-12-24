import Java from "frida-java-bridge";
import type { AppInfo } from "../shared/entryPoint";

// Without the Application of the app, which doesn't exist yet while Frida Gadget lets the app wait at its start.
export function describeApp(): AppInfo {
  let app: AppInfo | undefined;
  Java.vm.perform(() => {
    const activityThread = Java.use("android.app.ActivityThread").currentActivityThread();
    const identifier: string = activityThread.mBoundApplication.value.appInfo.value.packageName.value;
    const packageManager = activityThread.getSystemContext().getPackageManager();
    const info = packageManager.getPackageInfo(identifier, 0);
    app = {
      identifier,
      name: String(packageManager.getApplicationLabel(info.applicationInfo.value)),
      version: info.versionName.value ?? undefined,
      build: String(info.versionCode.value),
    };
  });
  return app!;
}
