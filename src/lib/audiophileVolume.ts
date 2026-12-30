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
