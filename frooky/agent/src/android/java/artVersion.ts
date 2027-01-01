const readMounts = (): string => File.readAllText("/proc/self/mountinfo");

// E.g. `360527520`, or undefined if it isn't known. Google updates ART independently of Android.
export function artVersion(read = readMounts): string | undefined {
  try {
    return / \/apex\/com\.android\.art@(\d+) /.exec(read())?.[1];
  } catch {
    return undefined;
  }
}
