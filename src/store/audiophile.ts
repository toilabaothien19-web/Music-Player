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

import { appendPlaybackLog, getPlaybackLogs, mergeSanitizedLogs } from '@/lib/playbackLog';
import { getItem, setItem } from '@/lib/storage';

const STORAGE_KEY = 'resonus.audiophile';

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
  activePeqBands: number;
  activeDspList: string[];
  resampled: boolean;
  outputMode: string;
  outputDeviceName: string;
  outputBackend: string;
  outputSampleRate: number;
  outputBitDepth: number;
  isDop: boolean;
  isRawDsd: boolean;
  feedbackHz: number;
  feedbackRateHz: number;
  hardwareVolumeDb: number;
  urbErrors: number;
  underruns: number;
  audioSessionId: number;
  isPlaying: boolean;
  testTone: boolean;
}

export interface DiagnosticsInfo {
  usbConnected: boolean;
  usbDeviceName: string;
  uacVersion: string;
  descriptorTree: string;
  feedbackHz: number;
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
}

export interface TrackTransitionEvent {
  uri: string;
}

export interface PlaybackErrorEvent {
  code: string;
  message: string;
}

export interface DacStateEvent {
  attached: boolean;
  connected: boolean;
  dac: UsbDacInfo | null;
  reason?: string;
}

export interface NativeAudiophileCore {
  isNativeAvailable: () => boolean;
  detectDac: () => UsbDacInfo[];
  connectDac: (vidPid?: string | null) => Promise<UsbDacInfo | null>;
  disconnectDac: () => Promise<void>;
  setOutputMode: (mode: OutputMode) => void;
  play: (uri: string, headers?: Record<string, string>) => Promise<{ ok: boolean; code?: string; error?: string }>;
  prepareNext: (uri: string, headers?: Record<string, string>) => Promise<{ ok: boolean; code?: string; error?: string }>;
  stop: () => void;
  pause: () => void;
  resume: () => void;
  seekTo: (ms: number) => void;
  setHardwareVolume: (db: number) => void;
  setBitPerfect: (enabled: boolean) => void;
  setPeqFilters: (enabled: boolean, preampDb: number, filters: PeqFilterBand[]) => void;
  importAutoEqPreset: (
    presetText: string,
  ) => Promise<{ preampDb: number; filters: PeqFilterBand[]; error?: string }>;
  setReplayGain: (trackGainDb: number, preampDb: number) => void;
  setChannelBalance: (balance: number) => void;
  setTargetSampleRate: (sampleRate: number) => void;
  setSafeVolumeOnNewDac: (enabled: boolean, safeDb: number) => void;
  playTestTone: (enabled: boolean) => void;
  getSignalPath: () => SignalPathInfo;
  getDiagnostics: () => DiagnosticsInfo;
  copyToClipboard: (text: string) => void;
  updateNotificationMetadata: (title: string, artist: string, isPlaying: boolean) => void;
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
  activePeqBands: 0,
  activeDspList: [],
  resampled: false,
  outputMode: 'AUTO',
  outputDeviceName: '—',
  outputBackend: '—',
  outputSampleRate: 0,
  outputBitDepth: 0,
  isDop: false,
  isRawDsd: false,
  feedbackHz: 0,
  feedbackRateHz: 0,
  hardwareVolumeDb: -20,
  urbErrors: 0,
  underruns: 0,
  audioSessionId: -1,
  isPlaying: false,
  testTone: false,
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

const DEFAULT_BANDS: PeqFilterBand[] = [
  { enabled: true, type: 'LSC', freq: 105, gain: 0, q: 0.71 },
  { enabled: true, type: 'PK', freq: 500, gain: 0, q: 1.0 },
  { enabled: true, type: 'PK', freq: 2000, gain: 0, q: 1.4 },
  { enabled: true, type: 'PK', freq: 6000, gain: 0, q: 2.0 },
  { enabled: true, type: 'HSC', freq: 10000, gain: 0, q: 0.71 },
];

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

interface StoredPrefs {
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
}

interface AudiophileState extends StoredPrefs {
  hydrated: boolean;
  nativeAvailable: boolean;
  detectedDacs: UsbDacInfo[];
  connectedDac: UsbDacInfo | null;
  hardwareVolumeDb: number;
  testToneEnabled: boolean;
  signalPath: SignalPathInfo;
  diagnostics: DiagnosticsInfo;
  lastError: string;
  hydrate: () => Promise<void>;
  shouldRoutePlayback: () => boolean;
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
  setHardwareVolumeDb: (db: number) => void;
  detectDacs: () => UsbDacInfo[];
  connectDac: (vidPid?: string | null) => Promise<UsbDacInfo | null>;
  disconnectDac: () => Promise<void>;
  toggleTestTone: (on: boolean) => void;
  refreshTelemetry: () => void;
  copyDiagnosticsLog: () => void;
}

let eventsWired = false;
let playbackBridgeHandlers: {
  onState?: (e: PlaybackStateEvent) => void;
  onTransition?: (e: TrackTransitionEvent) => void;
  onError?: (e: PlaybackErrorEvent) => void;
  onDacDetached?: () => void;
} = {};

export function registerAudiophilePlayerHandlers(handlers: typeof playbackBridgeHandlers) {
  playbackBridgeHandlers = handlers;
}

function persistPrefs(s: StoredPrefs) {
  const data: StoredPrefs = {
    outputMode: s.outputMode,
    autoSwitchUsbDac: s.autoSwitchUsbDac,
    bitPerfect: s.bitPerfect,
    peqEnabled: s.peqEnabled,
    peqPreampDb: s.peqPreampDb,
    peqFilters: s.peqFilters,
    channelBalance: s.channelBalance,
    targetSampleRate: s.targetSampleRate,
    safeVolumeOnNewDac: s.safeVolumeOnNewDac,
    safeVolumeDb: s.safeVolumeDb,
  };
  void setItem(STORAGE_KEY, JSON.stringify(data));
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
  } catch {
    // ignore if native library not loaded
  }
}

export const useAudiophile = create<AudiophileState>((set, get) => ({
  hydrated: false,
  nativeAvailable: false,
  outputMode: 'auto',
  autoSwitchUsbDac: true,
  bitPerfect: true,
  peqEnabled: false,
  peqPreampDb: 0,
  peqFilters: DEFAULT_BANDS,
  channelBalance: 0,
  targetSampleRate: 0,
  safeVolumeOnNewDac: true,
  safeVolumeDb: -20,
  detectedDacs: [],
  connectedDac: null,
  hardwareVolumeDb: -20,
  testToneEnabled: false,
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
    };

    set({ ...next, hydrated: true, nativeAvailable: nativeOk });
    if (nativeOk) {
      try {
        syncAllToNative(next);
        get().detectDacs();
        get().refreshTelemetry();
      } catch {
        // Never block app startup if native sync fails.
      }
    }

    if (audiophileNative && !eventsWired) {
      try {
        eventsWired = true;
        audiophileNative.addListener<PlaybackStateEvent>('onPlaybackStateChange', (e) => {
          playbackBridgeHandlers.onState?.(e);
        });
        audiophileNative.addListener<TrackTransitionEvent>('onTrackTransition', (e) => {
          playbackBridgeHandlers.onTransition?.(e);
        });
        audiophileNative.addListener<DacStateEvent>('onDacStateChange', (e) => {
          if (e.connected && e.dac) {
            const vol =
              typeof e.dac.initialVolumeDb === 'number'
                ? e.dac.initialVolumeDb
                : get().hardwareVolumeDb;
            set({ connectedDac: e.dac, hardwareVolumeDb: vol, lastError: '' });
            get().detectDacs();
            get().refreshTelemetry();
          } else if (e.reason === 'detached') {
            set({ connectedDac: null });
            get().detectDacs();
            get().refreshTelemetry();
            playbackBridgeHandlers.onDacDetached?.();
          } else if (e.attached && !e.connected && get().autoSwitchUsbDac && e.dac) {
            void get().connectDac(e.dac.vidPid);
          } else {
            set({ connectedDac: null });
            get().detectDacs();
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
    set({ outputMode: mode });
    audiophileNative?.setOutputMode(mode);
    persistPrefs(get());
    get().refreshTelemetry();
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

  setHardwareVolumeDb: (db) => {
    const clamped = Math.max(-96, Math.min(0, Math.round(db * 2) / 2));
    set({ hardwareVolumeDb: clamped });
    audiophileNative?.setHardwareVolume(clamped);
  },

  detectDacs: () => {
    if (!audiophileNative) return [];
    try {
      const list = audiophileNative.detectDac();
      const connected = list.find((d) => d.connected) ?? get().connectedDac;
      set({ detectedDacs: list, connectedDac: connected && list.some((d) => d.vidPid === connected.vidPid) ? connected : null });
      return list;
    } catch {
      return [];
    }
  },

  connectDac: async (vidPid) => {
    if (!audiophileNative) return null;
    try {
      const info = await audiophileNative.connectDac(vidPid ?? null);
      if (info) {
        set({
          connectedDac: info,
          hardwareVolumeDb:
            typeof info.initialVolumeDb === 'number'
              ? info.initialVolumeDb
              : get().hardwareVolumeDb,
          lastError: '',
        });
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
    set({ connectedDac: null });
    get().detectDacs();
    get().refreshTelemetry();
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
      set({ signalPath, diagnostics });
    } catch {
      // ignore
    }
  },

  copyDiagnosticsLog: () => {
    const diag = get().diagnostics;
    const sp = get().signalPath;
    const log = [
      `Signal Path: ${sp.sourceFormat} (${sp.sourceSampleRate} Hz / ${sp.sourceBitDepth}-bit) -> ${sp.decoder} -> ${sp.dspStatus} -> ${sp.outputMode} -> ${sp.outputBackend} (${sp.outputSampleRate} Hz / ${sp.outputBitDepth}-bit)`,
      `Feedback Hz: ${sp.feedbackHz.toFixed(2)} | URB Errors: ${sp.urbErrors} | Underruns: ${sp.underruns}`,
      `UAC Version: ${diag.uacVersion}`,
      diag.lastError ? `Last Error: ${diag.lastError}` : '',
      '',
      diag.descriptorTree,
    ]
      .filter(Boolean)
      .join('\n');
    try {
      audiophileNative?.copyToClipboard(log);
    } catch {
      // ignore
    }
  },
}));
