import { logger } from "../../shared/logger";
import type { ConstantSet, SystemConstants } from "../../shared/decoders/constantNames";
import type { NativeConstantsPresetName, NativeBitmaskPresetName } from "../../shared/frookySettings";
import { DARWIN_CONSTANTS } from "./nativeDarwinConstants.generated";
import { LINUX_CONSTANTS } from "./nativeLinuxConstants.generated";

type PresetName = NativeBitmaskPresetName | NativeConstantsPresetName;

// Generated from the headers of the NDK and the iOS SDK, as some values differ between the systems and architectures.
const SYSTEM_CONSTANTS: Record<string, Record<string, SystemConstants>> = { linux: LINUX_CONSTANTS, darwin: DARWIN_CONSTANTS };

export function systemConstants(platform: string = Process.platform, arch: string = Process.arch): SystemConstants | undefined {
  return SYSTEM_CONSTANTS[platform]?.[arch];
}

export function presetConstants(name: PresetName, platform: string = Process.platform, arch: string = Process.arch): ConstantSet | undefined {
  return systemConstants(platform, arch)?.presets[name];
}

export function resolvePreset(name: PresetName): ConstantSet | undefined {
  const constants = presetConstants(name);
  if (!constants) {
    logger.warn(
      `decoder: ${name} has values for Android and iOS on arm64 and x86_64, but this process is ${Process.platform} ${Process.arch}. The value is decoded as a number.`,
    );
  }
  return constants;
}
