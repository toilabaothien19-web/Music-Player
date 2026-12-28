/**
 * Pure per-device AutoEQ preset helpers.
 * No React Native or Expo imports so Node unit tests can exercise it directly.
 */
import type { AudioRoute } from './audioRouteTypes';

export interface DeviceEqFilterBand {
  enabled: boolean;
  type: string;
  freq: number;
  gain: number;
  q: number;
}

export interface DeviceEqPreset {
  deviceKey: string;
  label: string;
  preampDb: number;
  filters: DeviceEqFilterBand[];
  updatedAt: number;
}

export interface ResolvedOutputDevice {
  key: string;
  label: string;
  kind: 'usb' | 'bluetooth' | 'wired' | 'speaker';
}

export function resolveOutputDevice(
  connectedDac: { vidPid: string; productName?: string } | null | undefined,
  route: AudioRoute | null | undefined,
): ResolvedOutputDevice {
  if (connectedDac && connectedDac.vidPid) {
    const vp = connectedDac.vidPid.trim().toUpperCase();
    return {
      key: `usb:${vp}`,
      label: connectedDac.productName?.trim() || `USB DAC (${vp})`,
      kind: 'usb',
    };
  }
  if (route?.kind === 'bluetooth') {
    const clean = route.name.trim();
    const norm = clean ? clean.toLowerCase().replace(/\s+/g, '-') : 'generic';
    return {
      key: `bt:${norm}`,
      label: clean || 'Bluetooth',
      kind: 'bluetooth',
    };
  }
  if (route?.kind === 'wired') {
    return {
      key: 'wired',
      label: route.name.trim() || 'Wired Headphones',
      kind: 'wired',
    };
  }
  return {
    key: 'speaker',
    label: route?.name.trim() || 'Phone Speaker',
    kind: 'speaker',
  };
}

export function findDevicePreset(
  presets: readonly DeviceEqPreset[],
  deviceKey: string,
): DeviceEqPreset | null {
  return presets.find((p) => p.deviceKey === deviceKey) ?? null;
}

export function upsertDevicePreset(
  presets: readonly DeviceEqPreset[],
  preset: DeviceEqPreset,
): DeviceEqPreset[] {
  const idx = presets.findIndex((p) => p.deviceKey === preset.deviceKey);
  if (idx < 0) return [...presets, preset];
  return presets.map((p, i) => (i === idx ? preset : p));
}

export function removeDevicePreset(
  presets: readonly DeviceEqPreset[],
  deviceKey: string,
): DeviceEqPreset[] {
  return presets.filter((p) => p.deviceKey !== deviceKey);
}
