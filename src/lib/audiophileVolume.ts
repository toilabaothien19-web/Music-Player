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

export interface ActiveUsbVolumeSignalPath {
  hasHardwareVolume?: boolean;
  volumeMappingMode?: string;
}

export interface ActiveUsbVolumeDac {
  hasVolumeControl?: boolean;
}

/**
 * Single source of truth for displaying the active USB Exclusive volume mode across
 * `UsbVolumeHud`, `PlayerDacStatusPill`, `SignalPathSheet`, and `usb-exclusive.tsx`.
 *
 * Never trusts stale default `signalPath.volumeMappingMode === 'digital'` over an
 * active hardware-capable DAC while `volumeControlMode` is `'auto'` or `'dac_hardware'`.
 */
export function resolveActiveUsbVolumeMode(
  volumeControlMode: VolumeControlMode,
  signalPath: ActiveUsbVolumeSignalPath | null | undefined,
  connectedDac: ActiveUsbVolumeDac | null | undefined,
): EffectiveVolumeTarget {
  if (volumeControlMode === 'fixed_100') return 'fixed_100';
  if (volumeControlMode === 'digital') return 'digital';
  if (
    volumeControlMode === 'dac_hardware' ||
    (volumeControlMode === 'auto' &&
      Boolean(signalPath?.hasHardwareVolume || connectedDac?.hasVolumeControl))
  ) {
    return 'hardware_dac';
  }
  return 'digital';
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

export const VOLUME_MUTE_DB = -96;
export const VOLUME_MUTE_THRESHOLD_DB = -60.25;

/**
 * Maps DAC attenuation in dB (`-96` mute, `-60..0` linear) to a `0..100` integer percentage.
 * Mirrors `HardwareVolumeController.dbToVolumePercent` in Kotlin 1:1.
 */
export function dbToVolumePercent(db: number): number {
  if (!Number.isFinite(db) || db <= VOLUME_MUTE_THRESHOLD_DB) return 0;
  const clamped = Math.max(-60, Math.min(0, db));
  return Math.max(1, Math.min(100, 1 + Math.round(((clamped + 60) / 60) * 99)));
}

/**
 * Maps a `0..100` integer percentage back to dB (`0%` = `-96 dB` mute, `1..100%` = linear `-60..0 dB`).
 * Mirrors `HardwareVolumeController.volumePercentToDb` in Kotlin 1:1.
 */
export function volumePercentToDb(pct: number): number {
  const clamped = Math.max(0, Math.min(100, Math.round(pct)));
  if (clamped === 0) return VOLUME_MUTE_DB;
  const ratio = (clamped - 1) / 99;
  return Math.max(-60, Math.min(0, -60 + ratio * 60));
}

/**
 * Steps attenuation smoothly across the `-96 dB` (mute) ↔ `-60 dB` boundary
 * so `+`/`-` buttons never jump weirdly or get stuck at the edge.
 */
export function stepVolumeDb(currentDb: number, direction: 1 | -1, stepDb = 2): number {
  if (!Number.isFinite(currentDb)) return direction > 0 ? -60 : VOLUME_MUTE_DB;
  const safeStep = Number.isFinite(stepDb) && stepDb > 0 ? stepDb : 2;
  if (direction > 0 && currentDb < -60) return -60;
  if (direction < 0 && currentDb <= -60 + 0.01) return VOLUME_MUTE_DB;
  if (direction < 0 && currentDb > -60 && currentDb - safeStep < -60) return -60;
  const raw = direction > 0 ? currentDb + safeStep : currentDb - safeStep;
  const snapped = Math.round(raw * 2) / 2;
  return direction > 0 ? Math.min(0, snapped) : Math.max(-60, snapped);
}

export interface TrailingDebouncer {
  schedule: (fn: () => void) => void;
  cancel: () => void;
  flush: () => void;
}

/**
 * Trailing-edge debounce helper used to avoid spamming full diagnostics/telemetry
 * serialization while dragging a volume slider.
 */
export function createTrailingDebounce(delayMs: number): TrailingDebouncer {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending: (() => void) | null = null;

  const cancel = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    pending = null;
  };

  const flush = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    const fn = pending;
    pending = null;
    if (fn) fn();
  };

  const schedule = (fn: () => void) => {
    pending = fn;
    if (timer !== null) {
      clearTimeout(timer);
    }
    timer = setTimeout(flush, delayMs);
  };

  return { schedule, cancel, flush };
}

/**
 * Determines whether digital volume attenuation should show the Bit-Perfect warning banner.
 * Only warns when a USB DAC is actually connected so non-USB speaker/BT routes never mislead.
 */
export function isDigitalVolumeBlockingBitPerfect(params: {
  bitPerfect: boolean;
  connectedDac: unknown | null;
  volumeControlMode: VolumeControlMode;
  hasHardwareVolume: boolean;
  hardwareVolumeDb: number;
  digitalVolumeDb?: number;
  isPlaying?: boolean;
  bitPerfectBlockers?: readonly string[];
}): boolean {
  if (!params.bitPerfect || params.connectedDac == null) return false;
  if (
    params.bitPerfectBlockers?.some((blocker) =>
      blocker.toLowerCase().includes('digital volume'),
    )
  ) {
    return true;
  }
  const activeDb = params.isPlaying ? (params.digitalVolumeDb ?? 0) : params.hardwareVolumeDb;
  if (activeDb >= -0.05) return false;
  return (
    params.volumeControlMode === 'digital' ||
    (!params.hasHardwareVolume &&
      (params.volumeControlMode === 'auto' || params.volumeControlMode === 'dac_hardware'))
  );
}

/**
 * Floating `UsbVolumeHud` only appears when triggered by foreground hardware volume keys,
 * never when dragging sliders on Settings screens or from background/readback updates.
 */
export function shouldShowForegroundVolumeHud(source?: string): boolean {
  return source === 'foreground_key';
}

/**
 * Guards slider drags from jumping above the user's loud-volume threshold without confirmation.
 * Only triggers when crossing from `<= thresholdPct` to `> thresholdPct`.
 */
export function shouldConfirmLoudVolume(params: {
  enabled: boolean;
  thresholdPct: number;
  currentDb: number;
  nextDb: number;
  fixedVolume?: boolean;
}): boolean {
  if (!params.enabled || params.fixedVolume) return false;
  const currentPct = dbToVolumePercent(params.currentDb);
  const nextPct = dbToVolumePercent(params.nextDb);
  return currentPct <= params.thresholdPct && nextPct > params.thresholdPct;
}
