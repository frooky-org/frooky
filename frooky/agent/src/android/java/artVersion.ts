// E.g. `360527520`, or undefined if it isn't known. Google updates ART independently of Android.
export function artVersion(mounts = File.readAllText("/proc/self/mountinfo")): string | undefined {
  return / \/apex\/com\.android\.art@(\d+) /.exec(mounts)?.[1];
}
