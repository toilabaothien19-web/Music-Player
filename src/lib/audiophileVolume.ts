/**
 * Pure volume target resolver for the audiophile audio engine.
 *
 * Kept free of React Native / Expo imports so unit tests can run directly under Node.
 */
import type { OutputMode, VolumeControlMode } from './audiophileDefaults';

export type EffectiveVolumeTarget = 'fixed_100' | 'hardware_dac' | 'digital';

export interface ResolveVolumeTargetParams {
  mode: VolumeControlMode;
  outputMode: OutputMode;
  connectedDac: { hasVolumeControl: boolean } | null;
  signalPathHasHwVol?: boolean;
  signalPathActive?: boolean;
}

/**
 * Determines which volume stage actually controls level for the current output route.
 *
 * - `fixed_100` always locks both hardware and digital gain to 0 dB.
 * - `digital` always uses DSP digital attenuation.
 * - `dac_hardware` and `auto` only use USB DAC hardware volume when actively routed
 *   through USB Exclusive (`usb_exclusive` or `auto` with a connected DAC) and a
 *   working Playback Feature Unit is available (respecting runtime `signalPathHasHwVol`
 *   failure reports when USB Exclusive is active).
 */
export function resolveEffectiveVolumeTarget({
  mode,
  outputMode,
  connectedDac,
  signalPathHasHwVol,
  signalPathActive,
}: ResolveVolumeTargetParams): EffectiveVolumeTarget {
  if (mode === 'fixed_100') return 'fixed_100';
  if (mode === 'digital') return 'digital';

  const usbExclusiveRoute =
    connectedDac != null && (outputMode === 'usb_exclusive' || outputMode === 'auto');
  if (!usbExclusiveRoute) return 'digital';

  const hwAvailable = signalPathActive
    ? (signalPathHasHwVol ?? connectedDac.hasVolumeControl)
    : connectedDac.hasVolumeControl;

  if (mode === 'dac_hardware') {
    return hwAvailable ? 'hardware_dac' : 'digital';
  }
  return hwAvailable ? 'hardware_dac' : 'digital';
}

export interface MergeableDacInfo {
  vidPid: string;
  hasVolumeControl?: boolean;
  uacVersion?: string;
  initialVolumeDb?: number;
  isFirstConnection?: boolean;
  effectiveVolumeControlMode?: VolumeControlMode;
  hasSavedVolumeMode?: boolean;
}

/**
 * Merges a freshly polled USB device entry with the previously stored connected DAC
 * so stripped `listAudioDacs()` entries never wipe `hasVolumeControl`, `uacVersion`,
 * or per-DAC volume mode metadata.
 */
export function mergeConnectedDacInfo<
  T extends MergeableDacInfo,
  P extends MergeableDacInfo = T,
>(
  detected: T | null,
  previous: P | null,
): (T & MergeableDacInfo) | null {
  if (detected == null) return null;
  if (previous == null || previous.vidPid !== detected.vidPid) return detected;
  return {
    ...detected,
    ...(detected.hasVolumeControl === undefined && previous.hasVolumeControl !== undefined
      ? { hasVolumeControl: previous.hasVolumeControl }
      : {}),
    ...(detected.uacVersion === undefined && previous.uacVersion !== undefined
      ? { uacVersion: previous.uacVersion }
      : {}),
    ...(detected.initialVolumeDb === undefined && previous.initialVolumeDb !== undefined
      ? { initialVolumeDb: previous.initialVolumeDb }
      : {}),
    ...(detected.isFirstConnection === undefined && previous.isFirstConnection !== undefined
      ? { isFirstConnection: previous.isFirstConnection }
      : {}),
    ...(detected.effectiveVolumeControlMode === undefined &&
    previous.effectiveVolumeControlMode !== undefined
      ? { effectiveVolumeControlMode: previous.effectiveVolumeControlMode }
      : {}),
    ...(detected.hasSavedVolumeMode === undefined && previous.hasSavedVolumeMode !== undefined
      ? { hasSavedVolumeMode: previous.hasSavedVolumeMode }
      : {}),
  };
}

/**
 * Resolves the volume control mode when a USB DAC connects.
 * Unseen DACs never inherit `fixed_100` from a previously connected DAC.
 */
export function resolveConnectedDacVolumeMode(params: {
  effectiveVolumeControlMode?: VolumeControlMode;
  hasSavedVolumeMode?: boolean;
  currentGlobalMode: VolumeControlMode;
}): VolumeControlMode {
  if (params.effectiveVolumeControlMode) return params.effectiveVolumeControlMode;
  if (!params.hasSavedVolumeMode) return 'auto';
  return params.currentGlobalMode;
}

/**
 * Computes a safe attenuated dB level when exiting `fixed_100`:
 * restores the DAC's previously saved attenuated volume if strictly below -0.05 dB,
 * otherwise falls back to `safeVolumeDb` (or -20 dB), clamped strictly below 0 dB.
 */
export function resolveReturnVolumeDbFromFixed100(params: {
  savedDacDb?: number | null;
  safeVolumeDb: number;
  defaultSafeDb?: number;
}): number {
  if (
    typeof params.savedDacDb === 'number' &&
    Number.isFinite(params.savedDacDb) &&
    params.savedDacDb < -0.05
  ) {
    return Math.max(-96, Math.min(0, params.savedDacDb));
  }
  const fallback = params.safeVolumeDb < -0.05 ? params.safeVolumeDb : (params.defaultSafeDb ?? -20);
  return Math.max(-96, Math.min(-0.5, fallback));
}
