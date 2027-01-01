import { requireOptionalNativeModule } from 'expo-modules-core';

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

export interface AutoEqImportResult {
  preampDb: number;
  filters: PeqFilterBand[];
  error?: string;
}

export type VolumeControlMode = 'auto' | 'dac_hardware' | 'digital' | 'fixed_100';

export type TransientFocusLossMode = 'duck' | 'pause' | 'ignore';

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

export interface HardwareVolumeChangeEvent {
  volumeDb: number;
  isHardware: boolean;
  source?: string;
  hwVolumeLocked?: boolean;
  readbackDb?: number;
}

export interface TransportCommandEvent {
  action: string;
  value?: number;
}

export interface CueTrackInfo {
  number: number;
  title: string;
  performer: string;
  filePath: string;
  index00Ms?: number | null;
  startMs: number;
  endMs?: number | null;
  uri: string;
}

export interface CueSheetResult {
  albumTitle?: string;
  albumPerformer?: string;
  encoding?: string;
  tracks?: CueTrackInfo[];
  error?: string;
}

export interface SacdInspectResult {
  isValid: boolean;
  albumTitle: string;
  areaLabel: string;
  trackCount: number;
  isDstCompressed: boolean;
  sampleRateHz: number;
  statusMessage: string;
  error?: string;
}

export interface LanEntryInfo {
  name: string;
  path: string;
  isDir: boolean;
  sizeBytes: number;
}

export interface AudioTagsInfo {
  title: string;
  artist: string;
  album: string;
  year: number | null;
  genre: string;
  hasCover: boolean;
  coverBase64: string;
  error?: string;
}

export interface EngineErrorEvent {
  code?: string;
  message: string;
  playSeq?: number;
}

type AudiophileEvents = {
  onPlaybackStateChange: (event: PlaybackStateEvent) => void;
  onTrackTransition: (event: TrackTransitionEvent) => void;
  onPlaybackError: (event: PlaybackErrorEvent) => void;
  onDacStateChange: (event: DacStateEvent) => void;
  onHardwareVolumeChange: (event: HardwareVolumeChangeEvent) => void;
  onError: (event: EngineErrorEvent) => void;
  onTransportCommand: (event: TransportCommandEvent) => void;
};

interface NativeAudiophileCore {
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
  notePlaySeq?: (playSeq: number) => void;
  noteNextSeq?: (nextSeq: number) => void;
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
  importAutoEqPreset: (presetText: string) => Promise<AutoEqImportResult>;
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
  getSavedDacVolume?: (vidPid?: string | null) => number | null;
  switchVolumeControlMode?: (
    mode: VolumeControlMode,
    targetDb: number,
  ) => { mode: VolumeControlMode; appliedDb: number; isHardware: boolean };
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
  parseCueFile: (path: string) => Promise<CueSheetResult>;
  inspectSacdIso: (path: string) => Promise<SacdInspectResult>;
  lanList: (params: {
    protocol: 'webdav' | 'ftp' | 'smb';
    hostOrUrl: string;
    port: number;
    share?: string;
    path: string;
    username: string;
    password: string;
    domain?: string;
  }) => Promise<{ entries: LanEntryInfo[]; error?: string }>;
  smbPrepareStream: (params: {
    host: string;
    port: number;
    share: string;
    filePath: string;
    username: string;
    password: string;
    domain?: string;
  }) => Promise<{ url?: string; headers?: Record<string, string>; error?: string }>;
  readAudioTags: (path: string) => Promise<AudioTagsInfo>;
  writeAudioTags: (path: string, tags: Partial<AudioTagsInfo>) => Promise<{ ok: boolean; error?: string }>;
  saveLocalLrc: (audioPath: string, lrcText: string) => Promise<{ ok: boolean; path?: string; error?: string }>;
  copyToClipboard: (text: string) => void;
  updateNotificationMetadata: (title: string, artist: string, isPlaying: boolean) => void;
  updateMediaMetadata?: (meta: {
    title?: string;
    artist?: string;
    album?: string;
    isPlaying?: boolean;
    durationMs?: number;
    positionMs?: number;
    artworkUrl?: string;
  }) => void;
  addListener: <K extends keyof AudiophileEvents>(
    eventName: K,
    listener: AudiophileEvents[K],
  ) => { remove: () => void };
}

const native = requireOptionalNativeModule<NativeAudiophileCore>('AudiophileCore');

export const isAudiophileNativeAvailable = (): boolean => {
  if (!native) return false;
  try {
    return native.isNativeAvailable();
  } catch {
    return false;
  }
};

export const AudiophileCore = native;
export default native;
