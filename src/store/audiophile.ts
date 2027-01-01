/**
 * Audiophile Audio Engine & USB DAC store.
 *
 * Bridges the local `AudiophileCore` Expo module (`modules/audiophile-core`) into
 * Resonus's playback layer and Settings UI. Persists user preferences via
 * `@/lib/storage` and gracefully degrades when running on non-Android platforms
 * or builds without `libaudio_core.so`.
 */
import { requireOptionalNativeModule } from 'expo-modules-core';
import { Platform } from 'react-native';
import { create } from 'zustand';

import { tg } from '@/i18n';
import { getAudioRoute, subscribeAudioRoute } from '@/lib/audioRoute';
import {
  findDevicePreset,
  removeDevicePreset,
  resolveOutputDevice,
  upsertDevicePreset,
  type DeviceEqPreset,
} from '@/lib/deviceEq';
import { appendPlaybackLog, getPlaybackLogs, mergeSanitizedLogs } from '@/lib/playbackLog';
import {
  buildDefaultAudiophilePrefs,
  DEFAULT_PEQ_BANDS as DEFAULT_BANDS,
  extractAudiophilePrefs,
  resolveTransientFocusLossAction,
  type AudiophileStoredPrefs,
  type CrossfeedPreset,
  type DigitalHeadroomDb,
  type LoudVolumeThresholdPct,
  type OutputBitDepthPref,
  type OutputMode,
  type PeqFilterBand,
  type PeqFilterType,
  type TransientFocusLossMode,
  type VolumeControlMode,
} from '@/lib/audiophileDefaults';
import {
  createTrailingDebounce,
  dbToVolumePercent,
  mergeConnectedDacInfo,
  resolveConnectedDacVolumeMode,
  resolveEffectiveVolumeTarget,
  resolveReturnVolumeDbFromFixed100,
  shouldConfirmLoudVolume,
  shouldShowForegroundVolumeHud,
  volumePercentToDb,
} from '@/lib/audiophileVolume';
import { getItem, setItem } from '@/lib/storage';
import { useToast } from '@/store/toast';

export { dbToVolumePercent, volumePercentToDb };

const volumeTelemetryDebouncer = createTrailingDebounce(250);

export {
  buildDefaultAudiophilePrefs,
  extractAudiophilePrefs,
  resolveTransientFocusLossAction,
  type AudiophileStoredPrefs,
  type CrossfeedPreset,
  type DigitalHeadroomDb,
  type LoudVolumeThresholdPct,
  type OutputBitDepthPref,
  type OutputMode,
  type PeqFilterBand,
  type PeqFilterType,
  type TransientFocusLossMode,
  type VolumeControlMode,
};

const STORAGE_KEY = 'resonus.audiophile';

export interface UsbDacInfo {
  deviceId: number;
  vendorId: number;
  productId: number;
  vidPid: string;
  productName: string;
  manufacturerName: string;
  hasPermission: boolean;
  connected: boolean;
  uacVersion?: string;
  hasVolumeControl?: boolean;
  initialVolumeDb?: number;
  isFirstConnection?: boolean;
  effectiveVolumeControlMode?: VolumeControlMode;
  hasSavedVolumeMode?: boolean;
}

export interface SignalPathInfo {
  sourceFormat: string;
  sourceCodec: string;
  sourceSampleRate: number;
  sourceBitDepth: number;
  sourceBitrateKbps: number;
  sourceChannels: number;
  sourcePathOrServer: string;
  decoder: string;
  dspStatus: string;
  bitPerfect: boolean;
  bitPerfectActive: boolean;
  decodingPrecision: string;
  bitPerfectBlockers: string[];
  volumeMappingMode: 'hardware_dac' | 'fixed_100' | 'digital' | string;
  systemMixerBypassed: boolean;
  formatNegotiationStatus: 'established' | 'fallback' | 'waiting' | string;
  activePeqBands: number;
  activeDspList: string[];
  resampled: boolean;
  outputMode: string;
  outputDeviceName: string;
  outputBackend: string;
  outputSampleRate: number;
  outputBitDepth: number;
  outputChannels: number;
  isDop: boolean;
  isRawDsd: boolean;
  feedbackHz: number;
  feedbackRateHz: number;
  feedbackStale?: boolean;
  hardwareVolumeDb: number;
  hardwareVolumeReadbackDb?: number | null;
  hwVolumeLocked?: boolean;
  digitalVolumeDb?: number;
  urbErrors: number;
  underruns: number;
  audioSessionId: number;
  isPlaying: boolean;
  testTone: boolean;
  bufferWaterlineMs: number;
  isoInFlight: number;
  isoTotalUrbs: number;
  samplePeakDb: number;
  clippedSamples: number;
  invalidSamples: number;
  hasHardwareVolume: boolean;
  usbVidPid: string;
  uacVersion: string;
}

export interface BatteryDiagnosticsInfo {
  batteryUnrestricted: boolean;
  foregroundServiceActive: boolean;
  wakeLockActive: boolean;
  androidSdkInt: number;
  adpfSessionActive?: boolean;
  silentKeepAliveActive?: boolean;
}

export interface DiagnosticsInfo {
  usbConnected: boolean;
  usbDeviceName: string;
  uacVersion: string;
  descriptorTree: string;
  feedbackHz: number;
  feedbackOutliersRejected?: number;
  rawFeedbackHex?: string;
  urbErrors: number;
  underruns: number;
  activeAltSetting: number | null;
  activeEndpoint: number | null;
  lastError: string;
  lastErrorCode: string;
  recentLogs: string[];
}

export interface PlaybackStateEvent {
  isPlaying: boolean;
  positionMs: number;
  durationMs: number;
  ended: boolean;
  /** Monotonic play generation. Events from an older play are ignored. */
  playSeq?: number;
}

export interface TrackTransitionEvent {
  uri: string;
  playSeq?: number;
}

export interface PlaybackErrorEvent {
  code: string;
  message: string;
  playSeq?: number;
}

export interface DacStateEvent {
  attached: boolean;
  connected: boolean;
  dac: UsbDacInfo | null;
  reason?: string;
}

export interface TransportCommandEvent {
  action: string;
  value?: number;
}

export interface NativeAudiophileCore {
  isNativeAvailable: () => boolean;
  detectDac: () => UsbDacInfo[];
  connectDac: (vidPid?: string | null) => Promise<UsbDacInfo | null>;
  disconnectDac: () => Promise<void>;
  setOutputMode: (mode: OutputMode) => void;
  play: (
    uri: string,
    headers?: Record<string, string>,
    playSeq?: number,
  ) => Promise<{ ok: boolean; code?: string; error?: string }>;
  prepareNext: (
    uri: string,
    headers?: Record<string, string>,
    playSeq?: number,
  ) => Promise<{ ok: boolean; code?: string; error?: string }>;
  /** Publish the newest play generation before the matching `play` is queued. */
  notePlaySeq?: (playSeq: number) => void;
  /** Invalidate a gapless preload without touching the active play generation. */
  noteNextSeq?: (nextSeq: number) => void;
  /** Drop a preloaded gapless track without stopping the one that is playing. */
  clearNextTrack?: () => void;
  stop: () => void;
  pause: () => void;
  resume: () => void;
  seekTo: (ms: number) => void;
  setHardwareVolume: (db: number) => void;
  setDigitalVolume: (db: number) => void;
  setVolumeButtonControl: (enabled: boolean, stepDb: number) => void;
  setBitPerfect: (enabled: boolean) => void;
  setPeqFilters: (enabled: boolean, preampDb: number, filters: PeqFilterBand[]) => void;
  importAutoEqPreset: (
    presetText: string,
  ) => Promise<{ preampDb: number; filters: PeqFilterBand[]; error?: string }>;
  setReplayGain: (trackGainDb: number, preampDb: number) => void;
  setChannelBalance: (balance: number) => void;
  setTargetSampleRate: (sampleRate: number) => void;
  setCrossfeed: (enabled: boolean, preset: string, cutoffHz: number, feedDb: number) => void;
  setConvolver: (enabled: boolean, irPath: string, irName: string) => void;
  setSkipSilence: (enabled: boolean, thresholdDb: number, minMs: number) => void;
  setCrossfadeSec: (sec: number) => void;
  setPlaybackSpeed: (speed: number) => void;
  setDigitalHeadroomDb: (db: number) => void;
  setTpdfDither: (enabled: boolean) => void;
  setUsbExclusiveOptions: (
    outputBitDepth: number,
    fgBufferMs: number,
    bgBufferMs: number,
    bitDepthCompat: boolean,
    channelCompat: boolean,
    delayedUsbLink: boolean,
    smoothVolumeHandoff: boolean,
    volumeControlMode: string,
  ) => void;
  switchVolumeControlMode?: (
    mode: VolumeControlMode,
    targetDb: number,
  ) => { mode: VolumeControlMode; appliedDb: number; isHardware: boolean };
  getSavedDacVolume?: (vidPid?: string | null) => number | null;
  setOneUiKeepAliveEnabled?: (enabled: boolean) => void;
  setAudioFocusOptions?: (enabled: boolean, mode: TransientFocusLossMode) => void;
  setNotificationOptions?: (showCloseButton: boolean, terminateOnTaskRemoved: boolean) => void;
  resetSignalStats: () => void;
  getBatteryDiagnostics: () => BatteryDiagnosticsInfo;
  openBatteryOptimizationSettings: () => boolean;
  setSafeVolumeOnNewDac: (enabled: boolean, safeDb: number) => void;
  playTestTone: (enabled: boolean) => void;
  getSignalPath: () => SignalPathInfo;
  getDiagnostics: () => DiagnosticsInfo;
  parseCueFile: (path: string) => Promise<{
    albumTitle?: string;
    albumPerformer?: string;
    encoding?: string;
    tracks?: {
      number: number;
      title: string;
      performer: string;
      filePath: string;
      startMs: number;
      endMs?: number | null;
      uri: string;
    }[];
    error?: string;
  }>;
  inspectSacdIso: (path: string) => Promise<{
    isValid: boolean;
    albumTitle: string;
    areaLabel: string;
    trackCount: number;
    isDstCompressed: boolean;
    sampleRateHz: number;
    statusMessage: string;
    error?: string;
  }>;
  lanList: (params: {
    protocol: 'webdav' | 'ftp' | 'smb';
    hostOrUrl: string;
    port: number;
    share?: string;
    path: string;
    username: string;
    password: string;
    domain?: string;
  }) => Promise<{
    entries: { name: string; path: string; isDir: boolean; sizeBytes: number }[];
    error?: string;
  }>;
  smbPrepareStream: (params: {
    host: string;
    port: number;
    share: string;
    filePath: string;
    username: string;
    password: string;
    domain?: string;
  }) => Promise<{ url?: string; headers?: Record<string, string>; error?: string }>;
  readAudioTags: (path: string) => Promise<{
    title: string;
    artist: string;
    album: string;
    year: number | null;
    genre: string;
    hasCover: boolean;
    coverBase64: string;
    error?: string;
  }>;
  writeAudioTags: (
    path: string,
    tags: {
      title?: string;
      artist?: string;
      album?: string;
      year?: number | null;
      genre?: string;
      coverBase64?: string;
    },
  ) => Promise<{ ok: boolean; error?: string }>;
  saveLocalLrc: (audioPath: string, lrcText: string) => Promise<{ ok: boolean; path?: string; error?: string }>;
  copyToClipboard: (text: string) => void;
  updateNotificationMetadata: (title: string, artist: string, isPlaying: boolean) => void;
  updateMediaMetadata: (meta: {
    title: string;
    artist: string;
    album?: string;
    isPlaying: boolean;
    durationMs?: number;
    positionMs?: number;
    artworkUrl?: string;
  }) => void;
  addListener: <T>(eventName: string, listener: (event: T) => void) => { remove: () => void };
}

function loadAudiophileNative(): NativeAudiophileCore | null {
  if (Platform.OS !== 'android') return null;
  try {
    return requireOptionalNativeModule<NativeAudiophileCore>('AudiophileCore');
  } catch {
    return null;
  }
}

export const audiophileNative = loadAudiophileNative();

const EMPTY_SIGNAL_PATH: SignalPathInfo = {
  sourceFormat: 'Idle',
  sourceCodec: 'Idle',
  sourceSampleRate: 0,
  sourceBitDepth: 0,
  sourceBitrateKbps: 0,
  sourceChannels: 0,
  sourcePathOrServer: '',
  decoder: '—',
  dspStatus: 'Bit-Perfect Bypass (100% DSP Off)',
  bitPerfect: true,
  bitPerfectActive: false,
  decodingPrecision: 'Integer PCM',
  bitPerfectBlockers: [],
  volumeMappingMode: 'digital',
  systemMixerBypassed: false,
  formatNegotiationStatus: 'waiting',
  activePeqBands: 0,
  activeDspList: [],
  resampled: false,
  outputMode: 'AUTO',
  outputDeviceName: '—',
  outputBackend: '—',
  outputSampleRate: 0,
  outputBitDepth: 0,
  outputChannels: 0,
  isDop: false,
  isRawDsd: false,
  feedbackHz: 0,
  feedbackRateHz: 0,
  feedbackStale: false,
  hardwareVolumeDb: -20,
  hardwareVolumeReadbackDb: null,
  hwVolumeLocked: false,
  digitalVolumeDb: 0,
  urbErrors: 0,
  underruns: 0,
  audioSessionId: -1,
  isPlaying: false,
  testTone: false,
  bufferWaterlineMs: 0,
  isoInFlight: 0,
  isoTotalUrbs: 0,
  samplePeakDb: -120,
  clippedSamples: 0,
  invalidSamples: 0,
  hasHardwareVolume: false,
  usbVidPid: '',
  uacVersion: '',
};

const EMPTY_DIAGNOSTICS: DiagnosticsInfo = {
  usbConnected: false,
  usbDeviceName: '',
  uacVersion: '—',
  descriptorTree: 'No USB DAC connected.',
  feedbackHz: 0,
  urbErrors: 0,
  underruns: 0,
  activeAltSetting: null,
  activeEndpoint: null,
  lastError: '',
  lastErrorCode: '',
  recentLogs: [],
};

/** Pure-TS EqualizerAPO / AutoEQ preset parser used as immediate preview/fallback. */
export function parseAutoEqPresetText(
  text: string,
): { preampDb: number; filters: PeqFilterBand[]; error?: string } {
  let preampDb = 0;
  const filters: PeqFilterBand[] = [];
  const validTypes = new Set<string>(['PK', 'LSC', 'HSC', 'LS', 'HS', 'LP', 'HP', 'BP', 'NO', 'AP']);

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.split('#')[0]?.trim() ?? '';
    if (!line) continue;

    if (/^preamp:/i.test(line)) {
      const m = line.match(/preamp:\s*([+-]?\d+(?:\.\d+)?)/i);
      if (m) preampDb = Number.parseFloat(m[1]);
      continue;
    }

    if (/^filter\s*\d*\s*:/i.test(line)) {
      const after = line.split(':').slice(1).join(':').trim();
      const tokens = after.split(/\s+/);
      if (tokens.length < 4) continue;
      const enabled = tokens[0].toUpperCase() === 'ON';
      const typeRaw = tokens[1].toUpperCase();
      if (!validTypes.has(typeRaw)) {
        return { preampDb: 0, filters: [], error: `Unsupported filter type: ${tokens[1]}` };
      }
      let freq = 0;
      let gain = 0;
      let q = 0.707;
      for (let i = 2; i < tokens.length; i++) {
        const key = tokens[i].toLowerCase();
        const val = Number.parseFloat(tokens[i + 1] ?? '');
        if (key === 'fc' && Number.isFinite(val)) {
          freq = val;
          i++;
        } else if (key === 'gain' && Number.isFinite(val)) {
          gain = val;
          i++;
        } else if (key === 'q' && Number.isFinite(val)) {
          q = val;
          i++;
        }
      }
      if (freq > 0 && q > 0) {
        filters.push({ enabled, type: typeRaw as PeqFilterType, freq, gain, q });
      }
    }
  }

  if (filters.length === 0 && preampDb === 0) {
    return { preampDb: 0, filters: [], error: 'No valid Preamp or Filter entries found' };
  }
  return { preampDb, filters };
}

type StoredPrefs = AudiophileStoredPrefs;

interface AudiophileState extends StoredPrefs {
  hydrated: boolean;
  nativeAvailable: boolean;
  detectedDacs: UsbDacInfo[];
  connectedDac: UsbDacInfo | null;
  usbVolumePromptDac: UsbDacInfo | null;
  activeDeviceKey: string;
  activeDeviceLabel: string;
  hardwareVolumeDb: number;
  hwVolumeLocked: boolean;
  volumeHudTriggerId: number;
  signalSheetVisibleCount: number;
  pendingLoudVolumeDb: number | null;
  sliderResetSeq: number;
  testToneEnabled: boolean;
  signalSheetOpen: boolean;
  signalPath: SignalPathInfo;
  diagnostics: DiagnosticsInfo;
  lastError: string;
  hydrate: () => Promise<void>;
  shouldRoutePlayback: () => boolean;
  setSignalSheetOpen: (open: boolean) => void;
  setSignalSheetMounted: (mounted: boolean) => void;
  setOutputMode: (mode: OutputMode) => void;
  setAutoSwitchUsbDac: (on: boolean) => void;
  setBitPerfect: (on: boolean) => void;
  setPeqEnabled: (on: boolean) => void;
  setPeqPreampDb: (db: number) => void;
  updatePeqBand: (index: number, patch: Partial<PeqFilterBand>) => void;
  addPeqBand: () => void;
  removePeqBand: (index: number) => void;
  resetPeqBands: () => void;
  importAutoEq: (text: string) => Promise<{ ok: boolean; count: number; error?: string }>;
  setChannelBalance: (balance: number) => void;
  setTargetSampleRate: (rate: number) => void;
  setSafeVolumeOnNewDac: (on: boolean, safeDb?: number) => void;
  setConfirmLoudVolume: (on: boolean) => void;
  setLoudVolumeThresholdPct: (pct: LoudVolumeThresholdPct) => void;
  requestSliderVolumeDb: (db: number) => void;
  confirmPendingLoudVolume: () => void;
  cancelPendingLoudVolume: () => void;
  setHardwareVolumeDb: (db: number) => void;
  setAutoDeviceEqEnabled: (on: boolean) => void;
  saveCurrentPresetForDevice: () => void;
  deleteDevicePreset: (deviceKey: string) => void;
  syncActiveOutputDevice: (notify?: boolean) => void;
  setVolumeButtonControl: (enabled: boolean, stepDb?: number) => void;
  setCrossfeed: (preset: CrossfeedPreset, cutoffHz?: number, feedDb?: number) => void;
  setConvolver: (enabled: boolean, irPath?: string, irName?: string) => void;
  setSkipSilence: (enabled: boolean, thresholdDb?: number, minMs?: number) => void;
  setCrossfadeSec: (sec: number) => void;
  setPlaybackSpeed: (speed: number) => void;
  setOutputBitDepthPref: (depth: OutputBitDepthPref) => void;
  setVolumeControlMode: (mode: VolumeControlMode) => void;
  setSmoothVolumeHandoff: (on: boolean) => void;
  setDigitalHeadroomDb: (db: DigitalHeadroomDb) => void;
  setTpdfDitherEnabled: (on: boolean) => void;
  setFgBufferMs: (ms: number) => void;
  setBgBufferMs: (ms: number) => void;
  setBitDepthCompat: (on: boolean) => void;
  setChannelCompat: (on: boolean) => void;
  setDelayedUsbLink: (on: boolean) => void;
  setUsbPromptWhenClosed: (on: boolean) => void;
  setAskUsbVolumeOnConnect: (on: boolean) => void;
  dismissUsbVolumePrompt: () => void;
  applyUsbVolumeChoice: (
    choice: 'dac_hardware' | 'digital' | 'fixed_100',
    dontAskAgain: boolean,
  ) => void;
  setOneUiKeepAliveEnabled: (on: boolean) => void;
  setAudioFocusEnabled: (on: boolean) => void;
  setTransientFocusLossMode: (mode: TransientFocusLossMode) => void;
  setShowNotificationCloseButton: (on: boolean) => void;
  setTerminateOnTaskRemoved: (on: boolean) => void;
  restoreDefaults: () => AudiophileStoredPrefs;
  applyPrefsSnapshot: (snapshot: AudiophileStoredPrefs) => void;
  resetSignalStats: () => void;
  getBatteryDiagnostics: () => BatteryDiagnosticsInfo;
  openBatteryOptimizationSettings: () => boolean;
  detectDacs: () => UsbDacInfo[];
  connectDac: (vidPid?: string | null) => Promise<UsbDacInfo | null>;
  disconnectDac: () => Promise<void>;
  toggleTestTone: (on: boolean) => void;
  refreshTelemetry: () => void;
  copyDiagnosticsLog: () => void;
}

let eventsWired = false;
let routeUnsub: (() => void) | null = null;
let playbackBridgeHandlers: {
  onState?: (e: PlaybackStateEvent) => void;
  onTransition?: (e: TrackTransitionEvent) => void;
  onError?: (e: PlaybackErrorEvent) => void;
  onDacDetached?: () => void;
  onOutputRouteChanged?: (
    reason: 'dac_connected' | 'dac_disconnected' | 'output_mode_changed',
  ) => void;
  onTransport?: (e: TransportCommandEvent) => void;
} = {};

export function registerAudiophilePlayerHandlers(handlers: typeof playbackBridgeHandlers) {
  playbackBridgeHandlers = handlers;
}

function crossfeedDefaults(preset: CrossfeedPreset): [number, number] {
  switch (preset) {
    case 'chu_moy':
      return [700, 6.0];
    case 'jan_meier':
      return [650, 9.5];
    default:
      return [700, 4.5];
  }
}

function persistPrefs(s: StoredPrefs) {
  const data = extractAudiophilePrefs(s);
  void setItem(STORAGE_KEY, JSON.stringify(data));
}

function syncUsbExclusiveToNative(s: StoredPrefs) {
  if (!audiophileNative) return;
  try {
    audiophileNative.setUsbExclusiveOptions(
      s.outputBitDepthPref,
      s.fgBufferMs,
      s.bgBufferMs,
      s.bitDepthCompat,
      s.channelCompat,
      s.delayedUsbLink,
      s.smoothVolumeHandoff,
      s.volumeControlMode,
    );
  } catch {
    // ignore if unavailable
  }
}

function syncAllToNative(s: StoredPrefs) {
  if (!audiophileNative) return;
  try {
    audiophileNative.setOutputMode(s.outputMode);
    audiophileNative.setBitPerfect(s.bitPerfect);
    audiophileNative.setPeqFilters(s.peqEnabled, s.peqPreampDb, s.peqFilters);
    audiophileNative.setChannelBalance(s.channelBalance);
    audiophileNative.setTargetSampleRate(s.targetSampleRate);
    audiophileNative.setSafeVolumeOnNewDac(s.safeVolumeOnNewDac, s.safeVolumeDb);
    audiophileNative.setVolumeButtonControl(s.volumeButtonControlEnabled, s.volumeStepDb);
    audiophileNative.setCrossfeed(
      s.crossfeedEnabled && s.crossfeedPreset !== 'off',
      s.crossfeedPreset,
      s.crossfeedCutoffHz,
      s.crossfeedFeedDb,
    );
    audiophileNative.setConvolver(s.convolverEnabled, s.convolverIrPath, s.convolverIrName);
    audiophileNative.setSkipSilence(
      s.skipSilenceEnabled,
      s.skipSilenceThresholdDb,
      s.skipSilenceMinMs,
    );
    audiophileNative.setCrossfadeSec(s.crossfadeSec);
    audiophileNative.setPlaybackSpeed(s.playbackSpeed);
    audiophileNative.setDigitalHeadroomDb(s.digitalHeadroomDb);
    audiophileNative.setTpdfDither(s.tpdfDitherEnabled);
    audiophileNative.setOneUiKeepAliveEnabled?.(s.oneUiKeepAliveEnabled);
    audiophileNative.setAudioFocusOptions?.(s.audioFocusEnabled, s.transientFocusLossMode);
    audiophileNative.setNotificationOptions?.(
      s.showNotificationCloseButton,
      s.terminateOnTaskRemoved,
    );
    syncUsbExclusiveToNative(s);
  } catch {
    // ignore if native library not loaded
  }
}

function arraysEqual(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isSignalPathEqual(a: SignalPathInfo, b: SignalPathInfo): boolean {
  if (a === b) return true;
  const aObj = a as unknown as Record<string, unknown>;
  const bObj = b as unknown as Record<string, unknown>;
  const keys = Object.keys(bObj);
  if (keys.length !== Object.keys(aObj).length) return false;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const av = aObj[k];
    const bv = bObj[k];
    if (av === bv) continue;
    if (Array.isArray(av) && Array.isArray(bv)) {
      if (!arraysEqual(av as string[], bv as string[])) return false;
      continue;
    }
    return false;
  }
  return true;
}

function isDiagnosticsEqual(a: DiagnosticsInfo, b: DiagnosticsInfo): boolean {
  if (a === b) return true;
  const aObj = a as unknown as Record<string, unknown>;
  const bObj = b as unknown as Record<string, unknown>;
  const keys = Object.keys(bObj);
  if (keys.length !== Object.keys(aObj).length) return false;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const av = aObj[k];
    const bv = bObj[k];
    if (av === bv) continue;
    if (Array.isArray(av) && Array.isArray(bv)) {
      if (!arraysEqual(av as string[], bv as string[])) return false;
      continue;
    }
    return false;
  }
  return true;
}

export const useAudiophile = create<AudiophileState>((set, get) => ({
  hydrated: false,
  nativeAvailable: false,
  ...buildDefaultAudiophilePrefs(),
  detectedDacs: [],
  connectedDac: null,
  usbVolumePromptDac: null,
  activeDeviceKey: 'speaker',
  activeDeviceLabel: 'Phone Speaker',
  hardwareVolumeDb: -20,
  hwVolumeLocked: false,
  volumeHudTriggerId: 0,
  signalSheetVisibleCount: 0,
  pendingLoudVolumeDb: null,
  sliderResetSeq: 0,
  testToneEnabled: false,
  signalSheetOpen: false,
  signalPath: EMPTY_SIGNAL_PATH,
  diagnostics: EMPTY_DIAGNOSTICS,
  lastError: '',

  hydrate: async () => {
    let stored: Partial<StoredPrefs> | null = null;
    try {
      const raw = await getItem(STORAGE_KEY);
      if (raw) stored = JSON.parse(raw) as Partial<StoredPrefs>;
    } catch {
      // ignore corrupt storage
    }

    let nativeOk = false;
    if (audiophileNative) {
      try {
        nativeOk = audiophileNative.isNativeAvailable();
      } catch {
        nativeOk = false;
      }
    }

    const validDepths: OutputBitDepthPref[] = [0, 16, 24, 32];
    const validHeadrooms: DigitalHeadroomDb[] = [0, -1, -2, -3, -6];
    const validFocusModes: TransientFocusLossMode[] = ['duck', 'pause', 'ignore'];
    const validLoudThresholds: LoudVolumeThresholdPct[] = [60, 70, 80, 90];
    const rawDepth = stored?.outputBitDepthPref;
    const rawHeadroom = stored?.digitalHeadroomDb;
    const rawFocusMode = stored?.transientFocusLossMode;
    const rawLoudThreshold = stored?.loudVolumeThresholdPct;

    const next: StoredPrefs = {
      outputMode: stored?.outputMode ?? 'auto',
      autoSwitchUsbDac: stored?.autoSwitchUsbDac ?? true,
      bitPerfect: stored?.bitPerfect ?? true,
      peqEnabled: stored?.peqEnabled ?? false,
      peqPreampDb: typeof stored?.peqPreampDb === 'number' ? stored.peqPreampDb : 0,
      peqFilters:
        Array.isArray(stored?.peqFilters) && stored.peqFilters.length > 0
          ? stored.peqFilters
          : DEFAULT_BANDS,
      channelBalance: typeof stored?.channelBalance === 'number' ? stored.channelBalance : 0,
      targetSampleRate: typeof stored?.targetSampleRate === 'number' ? stored.targetSampleRate : 0,
      safeVolumeOnNewDac: stored?.safeVolumeOnNewDac ?? true,
      safeVolumeDb: typeof stored?.safeVolumeDb === 'number' ? stored.safeVolumeDb : -20,
      confirmLoudVolume: stored?.confirmLoudVolume ?? true,
      loudVolumeThresholdPct:
        rawLoudThreshold !== undefined && validLoudThresholds.includes(rawLoudThreshold)
          ? rawLoudThreshold
          : 80,
      autoDeviceEqEnabled: stored?.autoDeviceEqEnabled ?? true,
      devicePresets: Array.isArray(stored?.devicePresets) ? stored.devicePresets : [],
      volumeButtonControlEnabled: stored?.volumeButtonControlEnabled ?? true,
      volumeStepDb: typeof stored?.volumeStepDb === 'number' ? stored.volumeStepDb : 1.0,
      crossfeedEnabled: stored?.crossfeedEnabled ?? false,
      crossfeedPreset: stored?.crossfeedPreset ?? 'off',
      crossfeedCutoffHz: typeof stored?.crossfeedCutoffHz === 'number' ? stored.crossfeedCutoffHz : 700,
      crossfeedFeedDb: typeof stored?.crossfeedFeedDb === 'number' ? stored.crossfeedFeedDb : 4.5,
      convolverEnabled: stored?.convolverEnabled ?? false,
      convolverIrPath: typeof stored?.convolverIrPath === 'string' ? stored.convolverIrPath : '',
      convolverIrName: typeof stored?.convolverIrName === 'string' ? stored.convolverIrName : '',
      skipSilenceEnabled: stored?.skipSilenceEnabled ?? false,
      skipSilenceThresholdDb:
        typeof stored?.skipSilenceThresholdDb === 'number' ? stored.skipSilenceThresholdDb : -45,
      skipSilenceMinMs: typeof stored?.skipSilenceMinMs === 'number' ? stored.skipSilenceMinMs : 300,
      crossfadeSec: typeof stored?.crossfadeSec === 'number' ? stored.crossfadeSec : 0,
      playbackSpeed: typeof stored?.playbackSpeed === 'number' ? stored.playbackSpeed : 1.0,
      outputBitDepthPref: rawDepth !== undefined && validDepths.includes(rawDepth) ? rawDepth : 0,
      volumeControlMode: stored?.volumeControlMode ?? 'auto',
      smoothVolumeHandoff: stored?.smoothVolumeHandoff ?? true,
      digitalHeadroomDb:
        rawHeadroom !== undefined && validHeadrooms.includes(rawHeadroom) ? rawHeadroom : 0,
      tpdfDitherEnabled: stored?.tpdfDitherEnabled ?? false,
      fgBufferMs:
        typeof stored?.fgBufferMs === 'number' ? Math.max(50, Math.min(500, stored.fgBufferMs)) : 200,
      bgBufferMs:
        typeof stored?.bgBufferMs === 'number' ? Math.max(500, Math.min(3000, stored.bgBufferMs)) : 1500,
      bitDepthCompat: stored?.bitDepthCompat ?? true,
      channelCompat: stored?.channelCompat ?? true,
      delayedUsbLink: stored?.delayedUsbLink ?? false,
      usbPromptWhenClosed: stored?.usbPromptWhenClosed ?? false,
      askUsbVolumeOnConnect: stored?.askUsbVolumeOnConnect ?? true,
      oneUiKeepAliveEnabled: stored?.oneUiKeepAliveEnabled ?? true,
      audioFocusEnabled: stored?.audioFocusEnabled ?? true,
      transientFocusLossMode:
        rawFocusMode !== undefined && validFocusModes.includes(rawFocusMode) ? rawFocusMode : 'duck',
      showNotificationCloseButton: stored?.showNotificationCloseButton ?? true,
      terminateOnTaskRemoved: stored?.terminateOnTaskRemoved ?? true,
    };

    set({
      ...next,
      hardwareVolumeDb: next.volumeControlMode === 'fixed_100' ? 0 : -20,
      hydrated: true,
      nativeAvailable: nativeOk,
    });
    if (nativeOk) {
      try {
        syncAllToNative(next);
        get().detectDacs();
        get().refreshTelemetry();
      } catch {
        // Never block app startup if native sync fails.
      }
    }

    get().syncActiveOutputDevice(false);
    if (!routeUnsub) {
      try {
        routeUnsub = subscribeAudioRoute(() => {
          get().syncActiveOutputDevice(true);
        });
      } catch {
        // ignore if AudioRoute module unavailable
      }
    }

    if (audiophileNative && !eventsWired) {
      try {
        eventsWired = true;
        audiophileNative.addListener<PlaybackStateEvent>('onPlaybackStateChange', (e) => {
          if (e.isPlaying && !e.ended && get().lastError && !get().diagnostics.lastError) {
            set({ lastError: '' });
          }
          playbackBridgeHandlers.onState?.(e);
        });
        audiophileNative.addListener<TrackTransitionEvent>('onTrackTransition', (e) => {
          if (get().lastError) {
            set({ lastError: '' });
          }
          playbackBridgeHandlers.onTransition?.(e);
        });
        audiophileNative.addListener<{
          volumeDb: number;
          isHardware: boolean;
          source?: string;
          hwVolumeLocked?: boolean;
          readbackDb?: number;
        }>(
          'onHardwareVolumeChange',
          (e) => {
            if (typeof e.volumeDb === 'number') {
              const snapped = e.volumeDb > -0.01 ? 0 : e.volumeDb;
              const triggerHud = shouldShowForegroundVolumeHud(e.source);
              set((s) => ({
                hardwareVolumeDb: snapped,
                ...(triggerHud ? { volumeHudTriggerId: s.volumeHudTriggerId + 1 } : {}),
                ...(typeof e.hwVolumeLocked === 'boolean'
                  ? { hwVolumeLocked: e.hwVolumeLocked }
                  : {}),
                signalPath: {
                  ...s.signalPath,
                  ...(e.isHardware
                    ? { hardwareVolumeDb: snapped, digitalVolumeDb: 0 }
                    : { digitalVolumeDb: snapped, hardwareVolumeDb: 0 }),
                  ...(typeof e.hwVolumeLocked === 'boolean'
                    ? { hwVolumeLocked: e.hwVolumeLocked }
                    : {}),
                  ...(typeof e.readbackDb === 'number'
                    ? { hardwareVolumeReadbackDb: e.readbackDb }
                    : {}),
                },
              }));
              volumeTelemetryDebouncer.schedule(() => get().refreshTelemetry());
            }
          },
        );
        audiophileNative.addListener<DacStateEvent>('onDacStateChange', (e) => {
          if (e.reason === 'attached_secondary' || e.reason === 'detached_secondary') {
            get().detectDacs();
            return;
          }
          if (e.connected && e.dac) {
            const curMode = get().outputMode;
            const prevMode = get().volumeControlMode;
            const effectiveMode = resolveConnectedDacVolumeMode({
              effectiveVolumeControlMode: e.dac.effectiveVolumeControlMode,
              hasSavedVolumeMode: e.dac.hasSavedVolumeMode,
              currentGlobalMode: prevMode,
            });
            const vol =
              effectiveMode === 'fixed_100'
                ? 0
                : typeof e.dac.initialVolumeDb === 'number'
                  ? e.dac.initialVolumeDb
                  : get().hardwareVolumeDb;
            const shouldPrompt =
              curMode === 'usb_exclusive' &&
              (get().askUsbVolumeOnConnect ||
                (!e.dac.hasSavedVolumeMode && prevMode === 'fixed_100'));
            set((s) => ({
              connectedDac: e.dac,
              volumeControlMode: effectiveMode,
              hardwareVolumeDb: vol,
              hwVolumeLocked: false,
              signalPath: {
                ...s.signalPath,
                hardwareVolumeReadbackDb: null,
                hwVolumeLocked: false,
              },
              lastError: '',
              ...(shouldPrompt ? { usbVolumePromptDac: e.dac } : {}),
            }));
            get().detectDacs();
            get().syncActiveOutputDevice(true);
            get().refreshTelemetry();
            if (get().autoSwitchUsbDac && curMode === 'usb_exclusive') {
              playbackBridgeHandlers.onOutputRouteChanged?.('dac_connected');
            }
          } else if (e.reason === 'detached') {
            set((s) => ({
              connectedDac: null,
              usbVolumePromptDac: null,
              pendingLoudVolumeDb: null,
              sliderResetSeq: s.sliderResetSeq + 1,
              hwVolumeLocked: false,
              signalPath: {
                ...s.signalPath,
                digitalVolumeDb: 0,
                hardwareVolumeReadbackDb: null,
                hwVolumeLocked: false,
              },
            }));
            get().detectDacs();
            get().syncActiveOutputDevice(true);
            get().refreshTelemetry();
            playbackBridgeHandlers.onDacDetached?.();
          } else if (e.reason === 'replug_needed') {
            appendPlaybackLog(
              '[usb-hal] USB DAC not detected by Android USB HAL after releasing usbdevfs — unplug and replug DAC once',
            );
            try {
              useToast.getState().show(
                tg(
                  'Unplug and replug your USB DAC once so Android USB HAL can detect it',
                ),
              );
            } catch {
              // ignore if toast store not ready
            }
            get().refreshTelemetry();
          } else if (e.reason === 'attached' || e.reason === 'attached_passive') {
            const activeDac = get().connectedDac;
            if (activeDac != null && (!e.dac || e.dac.vidPid !== activeDac.vidPid)) {
              get().detectDacs();
              return;
            }
            if (
              e.reason === 'attached' &&
              e.attached &&
              !e.connected &&
              get().autoSwitchUsbDac &&
              get().outputMode === 'usb_exclusive' &&
              e.dac
            ) {
              void get().connectDac(e.dac.vidPid);
            } else {
              get().detectDacs();
              get().syncActiveOutputDevice(false);
              get().refreshTelemetry();
            }
          } else {
            set((s) => ({
              connectedDac: null,
              pendingLoudVolumeDb: null,
              sliderResetSeq: s.sliderResetSeq + 1,
              hwVolumeLocked: false,
              signalPath: {
                ...s.signalPath,
                digitalVolumeDb: 0,
                hardwareVolumeReadbackDb: null,
                hwVolumeLocked: false,
              },
            }));
            get().detectDacs();
            get().syncActiveOutputDevice(false);
            get().refreshTelemetry();
          }
        });
        audiophileNative.addListener<PlaybackErrorEvent>('onPlaybackError', (e) => {
          const code = e.code || 'PLAYBACK_ERROR';
          const msg = e.message ?? 'Unknown playback error';
          set({ lastError: msg });
          appendPlaybackLog(`[audiophile-core] [${code}] ${msg}`);
          playbackBridgeHandlers.onError?.({ code, message: msg });
        });
        audiophileNative.addListener<{ code?: string; message: string }>('onError', (e) => {
          const msg = e.message ?? 'Unknown engine error';
          set({ lastError: msg });
          appendPlaybackLog(`[engine] ${e.code ? `[${e.code}] ` : ''}${msg}`);
        });
        audiophileNative.addListener<TransportCommandEvent>('onTransportCommand', (e) => {
          playbackBridgeHandlers.onTransport?.(e);
        });
      } catch {
        eventsWired = false;
      }
    }
  },

  shouldRoutePlayback: () => {
    const s = get();
    if (!audiophileNative || !s.nativeAvailable) return false;
    if (s.outputMode === 'usb_exclusive') return s.connectedDac != null;
    if (s.outputMode === 'auto') return s.connectedDac != null;
    return true;
  },

  setOutputMode: (mode) => {
    const prev = get().outputMode;
    const leavingUsbExclusive =
      (get().connectedDac != null || prev === 'usb_exclusive') && mode !== 'usb_exclusive';
    if (mode !== 'usb_exclusive') {
      set((s) => ({
        outputMode: mode,
        connectedDac: null,
        usbVolumePromptDac: null,
        pendingLoudVolumeDb: null,
        sliderResetSeq: s.sliderResetSeq + 1,
        hwVolumeLocked: false,
        signalPath: {
          ...s.signalPath,
          digitalVolumeDb: 0,
          hardwareVolumeReadbackDb: null,
          hwVolumeLocked: false,
        },
      }));
    } else {
      set({ outputMode: mode });
    }
    audiophileNative?.setOutputMode(mode);
    persistPrefs(get());
    get().refreshTelemetry();
    if (prev !== mode) {
      if (leavingUsbExclusive && mode === 'android_direct') {
        // Give the Linux kernel ~600ms to finish re-binding snd-usb-audio before
        // DirectAudioTrackBridge queries USB audio output devices.
        setTimeout(() => {
          playbackBridgeHandlers.onOutputRouteChanged?.('output_mode_changed');
        }, 600);
      } else {
        playbackBridgeHandlers.onOutputRouteChanged?.('output_mode_changed');
      }
    }
  },

  setAutoSwitchUsbDac: (on) => {
    set({ autoSwitchUsbDac: on });
    persistPrefs(get());
  },

  setBitPerfect: (on) => {
    set({ bitPerfect: on });
    audiophileNative?.setBitPerfect(on);
    persistPrefs(get());
    get().refreshTelemetry();
  },

  setPeqEnabled: (on) => {
    set({ peqEnabled: on });
    audiophileNative?.setPeqFilters(on, get().peqPreampDb, get().peqFilters);
    persistPrefs(get());
    get().refreshTelemetry();
  },

  setPeqPreampDb: (db) => {
    const clamped = Math.max(-24, Math.min(12, Math.round(db * 2) / 2));
    set({ peqPreampDb: clamped });
    audiophileNative?.setPeqFilters(get().peqEnabled, clamped, get().peqFilters);
    persistPrefs(get());
  },

  updatePeqBand: (index, patch) => {
    const next = get().peqFilters.map((b, i) => (i === index ? { ...b, ...patch } : b));
    set({ peqFilters: next });
    audiophileNative?.setPeqFilters(get().peqEnabled, get().peqPreampDb, next);
    persistPrefs(get());
    get().refreshTelemetry();
  },

  addPeqBand: () => {
    const next: PeqFilterBand[] = [
      ...get().peqFilters,
      { enabled: true, type: 'PK', freq: 1000, gain: 0, q: 1.0 },
    ];
    set({ peqFilters: next });
    audiophileNative?.setPeqFilters(get().peqEnabled, get().peqPreampDb, next);
    persistPrefs(get());
  },

  removePeqBand: (index) => {
    const next = get().peqFilters.filter((_, i) => i !== index);
    set({ peqFilters: next });
    audiophileNative?.setPeqFilters(get().peqEnabled, get().peqPreampDb, next);
    persistPrefs(get());
  },

  resetPeqBands: () => {
    set({ peqPreampDb: 0, peqFilters: DEFAULT_BANDS });
    audiophileNative?.setPeqFilters(get().peqEnabled, 0, DEFAULT_BANDS);
    persistPrefs(get());
  },

  importAutoEq: async (text) => {
    let parsed: { preampDb: number; filters: PeqFilterBand[]; error?: string };
    if (audiophileNative && get().nativeAvailable) {
      parsed = await audiophileNative.importAutoEqPreset(text);
    } else {
      parsed = parseAutoEqPresetText(text);
    }
    if (parsed.error || parsed.filters.length === 0) {
      return { ok: false, count: 0, error: parsed.error ?? 'Invalid AutoEQ preset' };
    }
    set({
      peqEnabled: true,
      bitPerfect: false,
      peqPreampDb: parsed.preampDb,
      peqFilters: parsed.filters,
    });
    audiophileNative?.setBitPerfect(false);
    audiophileNative?.setPeqFilters(true, parsed.preampDb, parsed.filters);
    persistPrefs(get());
    get().refreshTelemetry();
    return { ok: true, count: parsed.filters.length };
  },

  setChannelBalance: (balance) => {
    const clamped = Math.max(-1, Math.min(1, Math.round(balance * 100) / 100));
    set({ channelBalance: clamped });
    audiophileNative?.setChannelBalance(clamped);
    persistPrefs(get());
  },

  setTargetSampleRate: (rate) => {
    set({ targetSampleRate: rate });
    audiophileNative?.setTargetSampleRate(rate);
    persistPrefs(get());
    get().refreshTelemetry();
  },

  setSafeVolumeOnNewDac: (on, safeDb) => {
    const db = safeDb ?? get().safeVolumeDb;
    set({ safeVolumeOnNewDac: on, safeVolumeDb: db });
    audiophileNative?.setSafeVolumeOnNewDac(on, db);
    persistPrefs(get());
  },

  setConfirmLoudVolume: (on) => {
    set({ confirmLoudVolume: on });
    persistPrefs(get());
  },

  setLoudVolumeThresholdPct: (pct) => {
    set({ loudVolumeThresholdPct: pct });
    persistPrefs(get());
  },

  requestSliderVolumeDb: (db) => {
    const s = get();
    if (
      shouldConfirmLoudVolume({
        enabled: s.confirmLoudVolume,
        thresholdPct: s.loudVolumeThresholdPct,
        currentDb: s.hardwareVolumeDb,
        nextDb: db,
        fixedVolume: s.volumeControlMode === 'fixed_100',
      })
    ) {
      set({ pendingLoudVolumeDb: db });
      return;
    }
    get().setHardwareVolumeDb(db);
  },

  confirmPendingLoudVolume: () => {
    const target = get().pendingLoudVolumeDb;
    set({ pendingLoudVolumeDb: null });
    if (typeof target === 'number') {
      get().setHardwareVolumeDb(target);
    }
  },

  cancelPendingLoudVolume: () => {
    set((s) => ({ pendingLoudVolumeDb: null, sliderResetSeq: s.sliderResetSeq + 1 }));
  },

  setSignalSheetOpen: (open) => {
    set({ signalSheetOpen: open });
    if (open) get().refreshTelemetry();
  },

  setSignalSheetMounted: (mounted) => {
    set((s) => ({
      signalSheetVisibleCount: Math.max(0, s.signalSheetVisibleCount + (mounted ? 1 : -1)),
    }));
  },

  setHardwareVolumeDb: (db) => {
    const { volumeControlMode: mode, outputMode, connectedDac, signalPath } = get();
    const rawClamped = Math.max(-96, Math.min(0, Math.round(db * 2) / 2));
    const clamped = rawClamped > -0.01 ? 0 : rawClamped;
    const target = resolveEffectiveVolumeTarget({
      mode,
      outputMode,
      connectedDac: connectedDac
        ? { hasVolumeControl: Boolean(connectedDac.hasVolumeControl) }
        : null,
      signalPathHasHwVol: signalPath.hasHardwareVolume,
      signalPathActive:
        signalPath.formatNegotiationStatus === 'established' &&
        signalPath.outputMode.startsWith('USB EXCLUSIVE'),
    });
    if (target === 'fixed_100') {
      set((s) => ({
        hardwareVolumeDb: 0,
        signalPath: { ...s.signalPath, hardwareVolumeDb: 0, digitalVolumeDb: 0 },
      }));
      // Never send SET_CUR = 0 dB in fixed_100; leave physical DAC volume untouched.
      audiophileNative?.setDigitalVolume(0);
      get().refreshTelemetry();
      return;
    }
    if (target === 'digital') {
      set((s) => ({
        hardwareVolumeDb: clamped,
        signalPath: { ...s.signalPath, digitalVolumeDb: clamped, hardwareVolumeDb: 0 },
      }));
      // Attenuate digital BEFORE lifting hardware volume to 0 dB to prevent loudness spikes.
      audiophileNative?.setDigitalVolume(clamped);
      audiophileNative?.setHardwareVolume(0);
      volumeTelemetryDebouncer.schedule(() => get().refreshTelemetry());
      return;
    }
    set((s) => ({
      hardwareVolumeDb: clamped,
      signalPath: { ...s.signalPath, hardwareVolumeDb: clamped, digitalVolumeDb: 0 },
    }));
    // Set hardware attenuation BEFORE lifting digital gain to 0 dB to prevent loudness spikes.
    audiophileNative?.setHardwareVolume(clamped);
    audiophileNative?.setDigitalVolume(0);
    volumeTelemetryDebouncer.schedule(() => get().refreshTelemetry());
  },

  setAutoDeviceEqEnabled: (on) => {
    set({ autoDeviceEqEnabled: on });
    persistPrefs(get());
    if (on) get().syncActiveOutputDevice(false);
  },

  saveCurrentPresetForDevice: () => {
    const s = get();
    const resolved = resolveOutputDevice(s.connectedDac, getAudioRoute());
    const preset: DeviceEqPreset = {
      deviceKey: resolved.key,
      label: resolved.label,
      preampDb: s.peqPreampDb,
      filters: s.peqFilters.map((f) => ({ ...f })),
      updatedAt: Date.now(),
    };
    const next = upsertDevicePreset(s.devicePresets, preset);
    set({
      devicePresets: next,
      activeDeviceKey: resolved.key,
      activeDeviceLabel: resolved.label,
    });
    persistPrefs(get());
  },

  deleteDevicePreset: (deviceKey) => {
    const next = removeDevicePreset(get().devicePresets, deviceKey);
    set({ devicePresets: next });
    persistPrefs(get());
  },

  syncActiveOutputDevice: (notify = false) => {
    const s = get();
    const resolved = resolveOutputDevice(s.connectedDac, getAudioRoute());
    const changed = resolved.key !== s.activeDeviceKey;
    set({ activeDeviceKey: resolved.key, activeDeviceLabel: resolved.label });
    if (!s.autoDeviceEqEnabled || !changed) return;

    const match = findDevicePreset(s.devicePresets, resolved.key);
    if (match && match.filters.length > 0) {
      const filters = match.filters.map((f) => ({
        enabled: f.enabled,
        type: f.type as PeqFilterType,
        freq: f.freq,
        gain: f.gain,
        q: f.q,
      }));
      set({
        peqEnabled: true,
        peqPreampDb: match.preampDb,
        peqFilters: filters,
      });
      audiophileNative?.setPeqFilters(true, match.preampDb, filters);
      persistPrefs(get());
      if (notify) {
        try {
          useToast.getState().show(`AutoEQ: ${match.label}`);
        } catch {
          // ignore if toast store not ready
        }
      }
      get().refreshTelemetry();
    }
  },

  setVolumeButtonControl: (enabled, stepDb) => {
    const step = stepDb ?? get().volumeStepDb;
    set({ volumeButtonControlEnabled: enabled, volumeStepDb: step });
    audiophileNative?.setVolumeButtonControl(enabled, step);
    persistPrefs(get());
  },

  setCrossfeed: (preset, cutoffHz, feedDb) => {
    const [defFc, defFd] = crossfeedDefaults(preset);
    const enabled = preset !== 'off';
    const fc = preset === 'custom' ? (cutoffHz ?? get().crossfeedCutoffHz) : defFc;
    const fd = preset === 'custom' ? (feedDb ?? get().crossfeedFeedDb) : defFd;
    set({
      crossfeedEnabled: enabled,
      crossfeedPreset: preset,
      crossfeedCutoffHz: Math.max(300, Math.min(2000, fc)),
      crossfeedFeedDb: Math.max(1, Math.min(15, fd)),
    });
    audiophileNative?.setCrossfeed(enabled, preset, get().crossfeedCutoffHz, get().crossfeedFeedDb);
    persistPrefs(get());
    get().refreshTelemetry();
  },

  setConvolver: (enabled, irPath, irName) => {
    const nextPath = irPath !== undefined ? irPath : get().convolverIrPath;
    const nextName = irName !== undefined ? irName : get().convolverIrName;
    const active = enabled && !!nextPath;
    set({
      convolverEnabled: active,
      convolverIrPath: nextPath,
      convolverIrName: nextName,
    });
    audiophileNative?.setConvolver(active, nextPath, nextName);
    persistPrefs(get());
    get().refreshTelemetry();
  },

  setSkipSilence: (enabled, thresholdDb, minMs) => {
    const th = thresholdDb ?? get().skipSilenceThresholdDb;
    const ms = minMs ?? get().skipSilenceMinMs;
    set({
      skipSilenceEnabled: enabled,
      skipSilenceThresholdDb: Math.max(-70, Math.min(-20, th)),
      skipSilenceMinMs: Math.max(100, Math.min(3000, ms)),
    });
    audiophileNative?.setSkipSilence(enabled, get().skipSilenceThresholdDb, get().skipSilenceMinMs);
    persistPrefs(get());
    get().refreshTelemetry();
  },

  setCrossfadeSec: (sec) => {
    const clamped = Math.max(0, Math.min(12, Math.round(sec * 2) / 2));
    set({ crossfadeSec: clamped });
    audiophileNative?.setCrossfadeSec(clamped);
    persistPrefs(get());
    get().refreshTelemetry();
  },

  setPlaybackSpeed: (speed) => {
    const clamped = Math.max(0.5, Math.min(2.0, Math.round(speed * 20) / 20));
    set({ playbackSpeed: clamped });
    audiophileNative?.setPlaybackSpeed(clamped);
    persistPrefs(get());
    get().refreshTelemetry();
  },

  setOutputBitDepthPref: (depth) => {
    set({ outputBitDepthPref: depth });
    syncUsbExclusiveToNative(get());
    persistPrefs(get());
    get().refreshTelemetry();
  },

  setVolumeControlMode: (mode) => {
    const prev = get();
    const prevMode = prev.volumeControlMode;
    let vol = mode === 'fixed_100'
      ? 0
      : prev.hardwareVolumeDb > -0.01
        ? 0
        : prev.hardwareVolumeDb;
    if (prevMode === 'fixed_100' && mode !== 'fixed_100') {
      const savedDacDb = audiophileNative?.getSavedDacVolume?.(prev.connectedDac?.vidPid ?? null) ?? null;
      vol = resolveReturnVolumeDbFromFixed100({
        savedDacDb,
        safeVolumeDb: prev.safeVolumeDb,
      });
    }
    set((s) => ({
      volumeControlMode: mode,
      pendingLoudVolumeDb: null,
      sliderResetSeq: s.sliderResetSeq + 1,
      hwVolumeLocked: false,
      signalPath: {
        ...s.signalPath,
        hardwareVolumeReadbackDb: null,
        hwVolumeLocked: false,
      },
    }));

    if (audiophileNative?.switchVolumeControlMode) {
      const res = audiophileNative.switchVolumeControlMode(mode, vol);
      const appliedDb = mode === 'fixed_100' ? 0 : (res?.appliedDb ?? vol);
      const isHw = mode !== 'fixed_100' && Boolean(res?.isHardware);
      set((s) => ({
        hardwareVolumeDb: appliedDb,
        hwVolumeLocked: false,
        signalPath: {
          ...s.signalPath,
          hardwareVolumeReadbackDb: null,
          hwVolumeLocked: false,
          ...(mode === 'fixed_100'
            ? { hardwareVolumeDb: 0, digitalVolumeDb: 0 }
            : isHw
              ? { hardwareVolumeDb: appliedDb, digitalVolumeDb: 0 }
              : { digitalVolumeDb: appliedDb, hardwareVolumeDb: 0 }),
        },
      }));
      persistPrefs(get());
      get().refreshTelemetry();
      return;
    }

    syncUsbExclusiveToNative(get());
    const target = resolveEffectiveVolumeTarget({
      mode,
      outputMode: prev.outputMode,
      connectedDac: prev.connectedDac
        ? { hasVolumeControl: Boolean(prev.connectedDac.hasVolumeControl) }
        : null,
      signalPathHasHwVol: prev.signalPath.hasHardwareVolume,
      signalPathActive:
        prev.signalPath.formatNegotiationStatus === 'established' &&
        prev.signalPath.outputMode.startsWith('USB EXCLUSIVE'),
    });
    if (target === 'fixed_100') {
      // Never send SET_CUR = 0 dB in fixed_100; leave physical DAC volume untouched.
      audiophileNative?.setDigitalVolume(0);
      set((s) => ({
        hardwareVolumeDb: 0,
        signalPath: { ...s.signalPath, hardwareVolumeDb: 0, digitalVolumeDb: 0 },
      }));
    } else if (target === 'digital') {
      // Attenuate digital BEFORE lifting hardware volume to 0 dB.
      audiophileNative?.setDigitalVolume(vol);
      audiophileNative?.setHardwareVolume(0);
      set((s) => ({
        hardwareVolumeDb: vol,
        signalPath: { ...s.signalPath, digitalVolumeDb: vol, hardwareVolumeDb: 0 },
      }));
    } else {
      // Set hardware attenuation BEFORE lifting digital gain to 0 dB.
      audiophileNative?.setHardwareVolume(vol);
      audiophileNative?.setDigitalVolume(0);
      set((s) => ({
        hardwareVolumeDb: vol,
        signalPath: { ...s.signalPath, hardwareVolumeDb: vol, digitalVolumeDb: 0 },
      }));
    }
    persistPrefs(get());
    get().refreshTelemetry();
  },

  setSmoothVolumeHandoff: (on) => {
    set({ smoothVolumeHandoff: on });
    syncUsbExclusiveToNative(get());
    persistPrefs(get());
  },

  setDigitalHeadroomDb: (db) => {
    set({ digitalHeadroomDb: db });
    audiophileNative?.setDigitalHeadroomDb(db);
    persistPrefs(get());
    get().refreshTelemetry();
  },

  setTpdfDitherEnabled: (on) => {
    set({ tpdfDitherEnabled: on });
    audiophileNative?.setTpdfDither(on);
    persistPrefs(get());
    get().refreshTelemetry();
  },

  setFgBufferMs: (ms) => {
    const clamped = Math.max(50, Math.min(500, Math.round(ms / 10) * 10));
    set({ fgBufferMs: clamped });
    syncUsbExclusiveToNative(get());
    persistPrefs(get());
  },

  setBgBufferMs: (ms) => {
    const clamped = Math.max(500, Math.min(3000, Math.round(ms / 100) * 100));
    set({ bgBufferMs: clamped });
    syncUsbExclusiveToNative(get());
    persistPrefs(get());
  },

  setBitDepthCompat: (on) => {
    set({ bitDepthCompat: on });
    syncUsbExclusiveToNative(get());
    persistPrefs(get());
  },

  setChannelCompat: (on) => {
    set({ channelCompat: on });
    syncUsbExclusiveToNative(get());
    persistPrefs(get());
  },

  setDelayedUsbLink: (on) => {
    set({ delayedUsbLink: on });
    syncUsbExclusiveToNative(get());
    persistPrefs(get());
  },

  setUsbPromptWhenClosed: (on) => {
    set({ usbPromptWhenClosed: on });
    persistPrefs(get());
  },

  setAskUsbVolumeOnConnect: (on) => {
    set({ askUsbVolumeOnConnect: on });
    persistPrefs(get());
  },

  dismissUsbVolumePrompt: () => {
    const { volumeControlMode, usbVolumePromptDac } = get();
    if (volumeControlMode === 'fixed_100' && usbVolumePromptDac && !usbVolumePromptDac.hasSavedVolumeMode) {
      get().setVolumeControlMode('auto');
    }
    set({ usbVolumePromptDac: null });
  },

  applyUsbVolumeChoice: (choice, dontAskAgain) => {
    if (choice === 'dac_hardware') {
      get().setVolumeButtonControl(true);
      get().setVolumeControlMode('dac_hardware');
    } else if (choice === 'digital') {
      get().setVolumeButtonControl(true);
      get().setVolumeControlMode('digital');
    } else {
      get().setVolumeControlMode('fixed_100');
      get().setBitPerfect(true);
    }
    if (dontAskAgain) {
      get().setAskUsbVolumeOnConnect(false);
      try {
        useToast.getState().show(
          tg(
            'You can re-enable or change this anytime in Settings → Audio Engine & USB DAC → Ask volume mode on USB DAC connect.',
          ),
        );
      } catch {
        // ignore if toast store unavailable
      }
    }
    set({ usbVolumePromptDac: null });
  },

  setOneUiKeepAliveEnabled: (on) => {
    set({ oneUiKeepAliveEnabled: on });
    try {
      audiophileNative?.setOneUiKeepAliveEnabled?.(on);
    } catch {
      // ignore if unavailable
    }
    persistPrefs(get());
  },

  setAudioFocusEnabled: (on) => {
    set({ audioFocusEnabled: on });
    try {
      audiophileNative?.setAudioFocusOptions?.(on, get().transientFocusLossMode);
    } catch {
      // ignore if unavailable
    }
    persistPrefs(get());
  },

  setTransientFocusLossMode: (mode) => {
    set({ transientFocusLossMode: mode });
    try {
      audiophileNative?.setAudioFocusOptions?.(get().audioFocusEnabled, mode);
    } catch {
      // ignore if unavailable
    }
    persistPrefs(get());
  },

  setShowNotificationCloseButton: (on) => {
    set({ showNotificationCloseButton: on });
    try {
      audiophileNative?.setNotificationOptions?.(on, get().terminateOnTaskRemoved);
    } catch {
      // ignore if unavailable
    }
    persistPrefs(get());
  },

  setTerminateOnTaskRemoved: (on) => {
    set({ terminateOnTaskRemoved: on });
    try {
      audiophileNative?.setNotificationOptions?.(get().showNotificationCloseButton, on);
    } catch {
      // ignore if unavailable
    }
    persistPrefs(get());
  },

  restoreDefaults: () => {
    const snapshot = extractAudiophilePrefs(get());
    const next = buildDefaultAudiophilePrefs(get().devicePresets);
    set({
      ...next,
      testToneEnabled: false,
      lastError: '',
    });
    persistPrefs(next);
    syncAllToNative(next);
    get().refreshTelemetry();
    return snapshot;
  },

  applyPrefsSnapshot: (snapshot) => {
    const cloned = extractAudiophilePrefs(snapshot);
    set({ ...cloned });
    persistPrefs(cloned);
    syncAllToNative(cloned);
    get().refreshTelemetry();
  },

  resetSignalStats: () => {
    try {
      audiophileNative?.resetSignalStats();
    } catch {
      // ignore
    }
    get().refreshTelemetry();
  },

  getBatteryDiagnostics: () => {
    try {
      if (audiophileNative) {
        return audiophileNative.getBatteryDiagnostics();
      }
    } catch {
      // ignore
    }
    return {
      batteryUnrestricted: false,
      foregroundServiceActive: false,
      wakeLockActive: false,
      androidSdkInt: 0,
    };
  },

  openBatteryOptimizationSettings: () => {
    try {
      return audiophileNative?.openBatteryOptimizationSettings() ?? false;
    } catch {
      return false;
    }
  },

  detectDacs: () => {
    if (!audiophileNative) return [];
    try {
      const list = audiophileNative.detectDac();
      const prev = get().connectedDac;
      const connectedRaw = list.find((d) => d.connected) ?? null;
      const candidate =
        connectedRaw ?? (prev && list.some((d) => d.vidPid === prev.vidPid) ? prev : null);
      const merged = mergeConnectedDacInfo(candidate, prev);
      set({ detectedDacs: list, connectedDac: merged });
      return list;
    } catch {
      return [];
    }
  },

  connectDac: async (vidPid) => {
    if (!audiophileNative) return null;
    try {
      if (get().outputMode !== 'usb_exclusive') {
        set({ outputMode: 'usb_exclusive' });
        audiophileNative.setOutputMode('usb_exclusive');
        persistPrefs(get());
      }
      const info = await audiophileNative.connectDac(vidPid ?? null);
      if (info) {
        const effectiveMode = resolveConnectedDacVolumeMode({
          effectiveVolumeControlMode: info.effectiveVolumeControlMode,
          hasSavedVolumeMode: info.hasSavedVolumeMode,
          currentGlobalMode: get().volumeControlMode,
        });
        set((s) => ({
          connectedDac: info,
          volumeControlMode: effectiveMode,
          hardwareVolumeDb:
            effectiveMode === 'fixed_100'
              ? 0
              : typeof info.initialVolumeDb === 'number'
                ? info.initialVolumeDb
                : get().hardwareVolumeDb,
          hwVolumeLocked: false,
          signalPath: {
            ...s.signalPath,
            hardwareVolumeReadbackDb: null,
            hwVolumeLocked: false,
          },
          lastError: '',
        }));
        get().detectDacs();
        get().refreshTelemetry();
      }
      return info;
    } catch (e) {
      set({ lastError: String(e) });
      return null;
    }
  },

  disconnectDac: async () => {
    if (!audiophileNative) return;
    await audiophileNative.disconnectDac();
    set((s) => ({
      connectedDac: null,
      usbVolumePromptDac: null,
      pendingLoudVolumeDb: null,
      sliderResetSeq: s.sliderResetSeq + 1,
      hwVolumeLocked: false,
      signalPath: {
        ...s.signalPath,
        digitalVolumeDb: 0,
        hardwareVolumeReadbackDb: null,
        hwVolumeLocked: false,
      },
    }));
    get().detectDacs();
    get().refreshTelemetry();
    playbackBridgeHandlers.onOutputRouteChanged?.('dac_disconnected');
  },

  toggleTestTone: (on) => {
    set({ testToneEnabled: on });
    try {
      audiophileNative?.playTestTone(on);
    } catch {
      set({ testToneEnabled: false });
    }
    get().refreshTelemetry();
  },

  refreshTelemetry: () => {
    if (!audiophileNative || !get().nativeAvailable) return;
    try {
      const signalPath = audiophileNative.getSignalPath();
      const diagnostics = audiophileNative.getDiagnostics();
      const cur = get();
      const clearErr =
        cur.lastError !== '' &&
        signalPath.isPlaying &&
        signalPath.formatNegotiationStatus === 'established' &&
        !diagnostics.lastError;
      const hwVolLost =
        cur.connectedDac?.hasVolumeControl === true &&
        signalPath.formatNegotiationStatus === 'established' &&
        signalPath.outputMode.startsWith('USB EXCLUSIVE') &&
        !signalPath.hasHardwareVolume;
      const nextLocked = Boolean(signalPath.hwVolumeLocked);
      if (
        isSignalPathEqual(cur.signalPath, signalPath) &&
        isDiagnosticsEqual(cur.diagnostics, diagnostics) &&
        nextLocked === cur.hwVolumeLocked &&
        !clearErr &&
        !hwVolLost
      ) {
        return;
      }
      set({
        signalPath,
        diagnostics,
        hwVolumeLocked: nextLocked,
        ...(clearErr ? { lastError: '' } : {}),
        ...(hwVolLost && cur.connectedDac
          ? { connectedDac: { ...cur.connectedDac, hasVolumeControl: false } }
          : {}),
      });
    } catch {
      // ignore
    }
  },

  copyDiagnosticsLog: () => {
    const diag = get().diagnostics;
    const sp = get().signalPath;
    const mergedLogs = mergeSanitizedLogs(getPlaybackLogs(), diag.recentLogs ?? []);
    const log = [
      `Signal Path: ${sp.sourceFormat} (${sp.sourceSampleRate} Hz / ${sp.sourceBitDepth}-bit) -> ${sp.decoder} -> ${sp.dspStatus} -> ${sp.outputMode} -> ${sp.outputDeviceName} (${sp.outputSampleRate} Hz / ${sp.outputBitDepth}-bit)`,
      `Mixer Bypassed: ${sp.systemMixerBypassed} | Bit-Perfect Active: ${sp.bitPerfectActive} | Session ID: ${sp.audioSessionId}`,
      `Feedback Hz: ${sp.feedbackHz.toFixed(2)} | URB Errors: ${sp.urbErrors} | Underruns: ${sp.underruns}`,
      `UAC Version: ${diag.uacVersion}`,
      diag.lastError ? `Last Error: ${diag.lastError}` : '',
      '',
      diag.descriptorTree,
      '',
      '--- Recent Diagnostics Log ---',
      ...(mergedLogs.length > 0 ? mergedLogs : ['(empty)']),
    ]
      .filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''))
      .join('\n');
    try {
      audiophileNative?.copyToClipboard(log);
    } catch {
      // ignore
    }
  },
}));
