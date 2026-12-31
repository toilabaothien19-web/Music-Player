/**
 * Pure defaults, snapshot cloning, and Audio Focus transient policy helpers for
 * the Audiophile Audio Engine. Kept free of React Native / Expo imports so unit
 * tests can exercise them directly in Node.
 */
import type { DeviceEqPreset } from '@/lib/deviceEq';

export type CrossfeedPreset = 'off' | 'default' | 'chu_moy' | 'jan_meier' | 'custom';

export type TransientFocusLossMode = 'duck' | 'pause' | 'ignore';

export type OutputMode =
  | 'auto'
  | 'usb_exclusive'
  | 'android_direct'
  | 'aaudio'
  | 'opensl_es'
  | 'audio_track';

export type PeqFilterType = 'PK' | 'LSC' | 'HSC' | 'LS' | 'HS' | 'LP' | 'HP' | 'BP' | 'NO' | 'AP';

export interface PeqFilterBand {
  enabled: boolean;
  type: PeqFilterType;
  freq: number;
  gain: number;
  q: number;
}

export type VolumeControlMode = 'auto' | 'dac_hardware' | 'digital' | 'fixed_100';

export type LoudVolumeThresholdPct = 60 | 70 | 80 | 90;

export type OutputBitDepthPref = 0 | 16 | 24 | 32;

export type DigitalHeadroomDb = 0 | -1 | -2 | -3 | -6;

export const DEFAULT_PEQ_BANDS: PeqFilterBand[] = [
  { enabled: true, type: 'LSC', freq: 105, gain: 0, q: 0.71 },
  { enabled: true, type: 'PK', freq: 500, gain: 0, q: 1.0 },
  { enabled: true, type: 'PK', freq: 2000, gain: 0, q: 1.4 },
  { enabled: true, type: 'PK', freq: 6000, gain: 0, q: 2.0 },
  { enabled: true, type: 'HSC', freq: 10000, gain: 0, q: 0.71 },
];

export interface AudiophileStoredPrefs {
  outputMode: OutputMode;
  autoSwitchUsbDac: boolean;
  bitPerfect: boolean;
  peqEnabled: boolean;
  peqPreampDb: number;
  peqFilters: PeqFilterBand[];
  channelBalance: number;
  targetSampleRate: number;
  safeVolumeOnNewDac: boolean;
  safeVolumeDb: number;
  confirmLoudVolume: boolean;
  loudVolumeThresholdPct: LoudVolumeThresholdPct;
  autoDeviceEqEnabled: boolean;
  devicePresets: DeviceEqPreset[];
  volumeButtonControlEnabled: boolean;
  volumeStepDb: number;
  crossfeedEnabled: boolean;
  crossfeedPreset: CrossfeedPreset;
  crossfeedCutoffHz: number;
  crossfeedFeedDb: number;
  convolverEnabled: boolean;
  convolverIrPath: string;
  convolverIrName: string;
  skipSilenceEnabled: boolean;
  skipSilenceThresholdDb: number;
  skipSilenceMinMs: number;
  crossfadeSec: number;
  playbackSpeed: number;
  outputBitDepthPref: OutputBitDepthPref;
  volumeControlMode: VolumeControlMode;
  smoothVolumeHandoff: boolean;
  digitalHeadroomDb: DigitalHeadroomDb;
  tpdfDitherEnabled: boolean;
  fgBufferMs: number;
  bgBufferMs: number;
  bitDepthCompat: boolean;
  channelCompat: boolean;
  delayedUsbLink: boolean;
  usbPromptWhenClosed: boolean;
  askUsbVolumeOnConnect: boolean;
  oneUiKeepAliveEnabled: boolean;
  audioFocusEnabled: boolean;
  transientFocusLossMode: TransientFocusLossMode;
  showNotificationCloseButton: boolean;
  terminateOnTaskRemoved: boolean;
}

/** Deep-clones user prefs so Undo snapshots cannot be mutated by later edits. */
export function extractAudiophilePrefs(s: AudiophileStoredPrefs): AudiophileStoredPrefs {
  return {
    outputMode: s.outputMode,
    autoSwitchUsbDac: s.autoSwitchUsbDac,
    bitPerfect: s.bitPerfect,
    peqEnabled: s.peqEnabled,
    peqPreampDb: s.peqPreampDb,
    peqFilters: s.peqFilters.map((f) => ({ ...f })),
    channelBalance: s.channelBalance,
    targetSampleRate: s.targetSampleRate,
    safeVolumeOnNewDac: s.safeVolumeOnNewDac,
    safeVolumeDb: s.safeVolumeDb,
    confirmLoudVolume: s.confirmLoudVolume,
    loudVolumeThresholdPct: s.loudVolumeThresholdPct,
    autoDeviceEqEnabled: s.autoDeviceEqEnabled,
    devicePresets: s.devicePresets.map((p) => ({
      ...p,
      filters: p.filters.map((f) => ({ ...f })),
    })),
    volumeButtonControlEnabled: s.volumeButtonControlEnabled,
    volumeStepDb: s.volumeStepDb,
    crossfeedEnabled: s.crossfeedEnabled,
    crossfeedPreset: s.crossfeedPreset,
    crossfeedCutoffHz: s.crossfeedCutoffHz,
    crossfeedFeedDb: s.crossfeedFeedDb,
    convolverEnabled: s.convolverEnabled,
    convolverIrPath: s.convolverIrPath,
    convolverIrName: s.convolverIrName,
    skipSilenceEnabled: s.skipSilenceEnabled,
    skipSilenceThresholdDb: s.skipSilenceThresholdDb,
    skipSilenceMinMs: s.skipSilenceMinMs,
    crossfadeSec: s.crossfadeSec,
    playbackSpeed: s.playbackSpeed,
    outputBitDepthPref: s.outputBitDepthPref,
    volumeControlMode: s.volumeControlMode,
    smoothVolumeHandoff: s.smoothVolumeHandoff,
    digitalHeadroomDb: s.digitalHeadroomDb,
    tpdfDitherEnabled: s.tpdfDitherEnabled,
    fgBufferMs: s.fgBufferMs,
    bgBufferMs: s.bgBufferMs,
    bitDepthCompat: s.bitDepthCompat,
    channelCompat: s.channelCompat,
    delayedUsbLink: s.delayedUsbLink,
    usbPromptWhenClosed: s.usbPromptWhenClosed,
    askUsbVolumeOnConnect: s.askUsbVolumeOnConnect,
    oneUiKeepAliveEnabled: s.oneUiKeepAliveEnabled,
    audioFocusEnabled: s.audioFocusEnabled,
    transientFocusLossMode: s.transientFocusLossMode,
    showNotificationCloseButton: s.showNotificationCloseButton,
    terminateOnTaskRemoved: s.terminateOnTaskRemoved,
  };
}

/** Builds clean Audio Engine defaults while optionally preserving saved per-device AutoEQ profiles. */
export function buildDefaultAudiophilePrefs(
  preserveDevicePresets: DeviceEqPreset[] = [],
): AudiophileStoredPrefs {
  return {
    outputMode: 'auto',
    autoSwitchUsbDac: true,
    bitPerfect: true,
    peqEnabled: false,
    peqPreampDb: 0,
    peqFilters: DEFAULT_PEQ_BANDS.map((f) => ({ ...f })),
    channelBalance: 0,
    targetSampleRate: 0,
    safeVolumeOnNewDac: true,
    safeVolumeDb: -20,
    confirmLoudVolume: true,
    loudVolumeThresholdPct: 80,
    autoDeviceEqEnabled: true,
    devicePresets: preserveDevicePresets.map((p) => ({
      ...p,
      filters: p.filters.map((f) => ({ ...f })),
    })),
    volumeButtonControlEnabled: true,
    volumeStepDb: 1.0,
    crossfeedEnabled: false,
    crossfeedPreset: 'off',
    crossfeedCutoffHz: 700,
    crossfeedFeedDb: 4.5,
    convolverEnabled: false,
    convolverIrPath: '',
    convolverIrName: '',
    skipSilenceEnabled: false,
    skipSilenceThresholdDb: -45,
    skipSilenceMinMs: 300,
    crossfadeSec: 0,
    playbackSpeed: 1.0,
    outputBitDepthPref: 0,
    volumeControlMode: 'auto',
    smoothVolumeHandoff: true,
    digitalHeadroomDb: 0,
    tpdfDitherEnabled: false,
    fgBufferMs: 200,
    bgBufferMs: 1500,
    bitDepthCompat: true,
    channelCompat: true,
    delayedUsbLink: false,
    usbPromptWhenClosed: false,
    askUsbVolumeOnConnect: true,
    oneUiKeepAliveEnabled: true,
    audioFocusEnabled: true,
    transientFocusLossMode: 'duck',
    showNotificationCloseButton: true,
    terminateOnTaskRemoved: true,
  };
}

/** Pure policy mirror of AudiophilePlaybackService transient ducking behavior. */
export function resolveTransientFocusLossAction(params: {
  mode: TransientFocusLossMode;
  bitPerfect: boolean;
  volumeControlMode: VolumeControlMode;
  hasHardwareVolume?: boolean;
}): 'duck_digital' | 'duck_hardware' | 'pause' | 'ignore' {
  if (params.mode === 'ignore') return 'ignore';
  if (params.mode === 'pause') return 'pause';
  if (!params.bitPerfect || params.volumeControlMode === 'digital') return 'duck_digital';
  if (params.volumeControlMode !== 'fixed_100' && params.hasHardwareVolume) {
    return 'duck_hardware';
  }
  return 'pause';
}
