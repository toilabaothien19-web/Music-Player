/**
 * Salt Player–inspired borderless 6-stage vertical timeline bottom sheet displaying
 * the live audio signal path:
 * 1. Source → 2. Resonus Core → 3. Playback Stream → 4. Sample rate conversion → 5. DSP → 6. Output.
 */
import { useRouter } from 'expo-router';
import { type ComponentProps, type ReactNode, useEffect, useState } from 'react';
import { AppState, Pressable, ScrollView, Text, View } from 'react-native';

import { type Song } from '@/api/subsonic';
import Icon from '@/components/Icon';
import { SheetModal } from '@/components/SheetModal';
import { UsbVolumeHud } from '@/components/UsbVolumeHud';
import { useAudioRoute } from '@/hooks/useAudioRoute';
import { type TFunction, useT } from '@/i18n';
import { resolveTranscodeFormat, transcodeTarget } from '@/lib/audioQuality';
import { resolveActiveUsbVolumeMode } from '@/lib/audiophileVolume';
import { routeLook } from '@/lib/audioRouteTypes';
import { dbToVolumePercent, useAudiophile } from '@/store/audiophile';
import { useAuthStore } from '@/store/auth';
import { useNetworkType } from '@/store/networkType';
import { activeDefaultAudioSessionId, localSourceFor, localSourceKindFor, usePlayerStore } from '@/store/player';
import { useSettings } from '@/store/settings';
import { useToast } from '@/store/toast';
import { fontSize, radius, spacing, themed, useThemeMode } from '@/theme';

function fmtHz(hz: number): string {
  if (!hz || hz <= 0) return '—';
  const khz = hz / 1000;
  return `${Number.isInteger(khz) ? khz : khz.toFixed(1)} kHz (${hz.toLocaleString()} Hz)`;
}

function serverHostLabel(serverUrl: string | undefined): string {
  if (!serverUrl) return 'Server';
  try {
    return serverUrl.replace(/^https?:\/\//i, '').split('/')[0] || serverUrl;
  } catch {
    return serverUrl;
  }
}

function localizeBlocker(t: TFunction, code: string): string {
  switch (code) {
    case 'EQ/DSP': return t('EQ/DSP');
    case 'FIR Convolver': return t('FIR Convolver');
    case 'BS2B Crossfeed': return t('BS2B Crossfeed');
    case 'ReplayGain': return t('ReplayGain');
    case 'Playback speed': return t('Playback speed');
    case 'Digital volume': return t('Digital volume');
    case 'Digital headroom': return t('Digital headroom');
    case 'Channel balance': return t('Channel balance');
    case 'Channel downmix': return t('Channel downmix');
    case 'Skip silence': return t('Skip silence');
    case 'Crossfade': return t('Crossfade');
    case 'TPDF dither': return t('TPDF dither');
    case 'Resampling': return t('Resampling');
    case 'Bit depth truncation': return t('Bit depth truncation');
    case 'DSD to PCM': return t('DSD to PCM');
    case 'System mixer': return t('System mixer');
    case 'Bit-Perfect disabled': return t('Bit-Perfect disabled');
    default: return code;
  }
}

function TimelineRow({
  label,
  value,
  accent,
}: {
  label: string;
  value: string;
  accent?: 'green' | 'amber';
}) {
  return (
    <View style={styles.kvRow}>
      <Text style={styles.kvLabel}>{label}</Text>
      <Text
        style={[
          styles.kvValue,
          accent === 'green' && styles.accentGreen,
          accent === 'amber' && styles.accentAmber,
        ]}
        numberOfLines={2}
      >
        {value}
      </Text>
    </View>
  );
}

function StageBlock({
  icon,
  title,
  tone = 'neutral',
  lineColor,
  isLast = false,
  children,
}: {
  icon: ComponentProps<typeof Icon>['name'];
  title: string;
  tone?: 'neutral' | 'green' | 'amber';
  lineColor: string;
  isLast?: boolean;
  children: ReactNode;
}) {
  const isLight = useThemeMode() === 'light';
  const iconColor =
    tone === 'green'
      ? isLight ? '#15803D' : '#4ADE80'
      : tone === 'amber'
        ? isLight ? '#B45309' : '#FBBF24'
        : isLight ? '#1F2937' : '#E5E7EB';
  return (
    <View style={styles.stageRow}>
      <View style={styles.rail}>
        <View
          style={[
            styles.node,
            tone === 'green'
              ? styles.nodeGreen
              : tone === 'amber'
                ? styles.nodeAmber
                : styles.nodeNeutral,
          ]}
        >
          <Icon name={icon} size={15} color={iconColor} />
        </View>
        {!isLast ? <View style={[styles.connector, { backgroundColor: lineColor }]} /> : null}
      </View>
      <View style={[styles.stageBody, isLast && { paddingBottom: spacing.sm }]}>
        <Text style={styles.stageTitle}>{title}</Text>
        <View style={styles.stageRows}>{children}</View>
        {!isLast ? <View style={styles.stageDivider} /> : null}
      </View>
    </View>
  );
}

export function SignalPathSheet({
  visible,
  song,
  onClose,
}: {
  visible: boolean;
  song: Song;
  onClose: () => void;
}) {
  const isLight = useThemeMode() === 'light';
  const t = useT();
  const router = useRouter();
  const toast = useToast((s) => s.show);
  const [atTop, setAtTop] = useState(true);
  const [appActive, setAppActive] = useState(() => AppState.currentState === 'active');

  const playbackEngine = usePlayerStore((s) => s.playbackEngine);
  const playerIsPlaying = usePlayerStore((s) => s.isPlaying);
  const outputMode = useAudiophile((s) => s.outputMode);
  const detectedDacs = useAudiophile((s) => s.detectedDacs);
  const signalPath = useAudiophile((s) => s.signalPath);
  const diagnostics = useAudiophile((s) => s.diagnostics);
  const connectedDac = useAudiophile((s) => s.connectedDac);
  const volumeControlMode = useAudiophile((s) => s.volumeControlMode);
  const hardwareVolumeDb = useAudiophile((s) => s.hardwareVolumeDb);
  const hwVolumeLocked = useAudiophile((s) => s.hwVolumeLocked);
  const peqPreampDb = useAudiophile((s) => s.peqPreampDb);
  const peqEnabled = useAudiophile((s) => s.peqEnabled);
  const refreshTelemetry = useAudiophile((s) => s.refreshTelemetry);
  const copyDiagnosticsLog = useAudiophile((s) => s.copyDiagnosticsLog);
  const setSignalSheetMounted = useAudiophile((s) => s.setSignalSheetMounted);

  const auth = useAuthStore((s) => s.auth);
  const audioRoute = useAudioRoute();
  const cellular = useNetworkType((s) => s.cellular);
  const maxBitRate = useSettings((s) => (cellular ? s.maxBitRateCellular : s.maxBitRate));
  const rawFormat = useSettings((s) => (cellular ? s.streamFormatCellular : s.streamFormat));
  const streamFormat = resolveTranscodeFormat(maxBitRate, rawFormat, cellular);
  const losslessOnly = useSettings((s) => s.streamLosslessOnly);
  useSettings((s) => s.preferDownloads);
  useAuthStore((s) => s.offline);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      setAppActive(state === 'active');
    });
    return () => sub.remove();
  }, []);

  useEffect(() => {
    if (!visible) return;
    setSignalSheetMounted(true);
    return () => {
      setSignalSheetMounted(false);
    };
  }, [visible, setSignalSheetMounted]);

  useEffect(() => {
    if (!visible || !appActive) return;
    refreshTelemetry();
    const timer = setInterval(refreshTelemetry, 1000);
    return () => {
      clearInterval(timer);
    };
  }, [visible, appActive, refreshTelemetry]);

  const isAudiophile = playbackEngine === 'audiophile';
  const effectivePlaying = isAudiophile ? signalPath.isPlaying : playerIsPlaying;
  const isRemote = playbackEngine === 'remote';
  const bitPerfectReal = isAudiophile && signalPath.bitPerfectActive;
  const localUri = localSourceFor(song);
  const localKind = localSourceKindFor(song);
  const target = transcodeTarget(song, maxBitRate, streamFormat, losslessOnly);
  const isTranscoded = !isAudiophile && !localUri && !song.url && target.bitRate > 0;
  const isWarning = (isAudiophile && signalPath.resampled) || isTranscoded;
  const isPassiveAnalogAdapter =
    outputMode === 'usb_exclusive' &&
    connectedDac == null &&
    detectedDacs.length === 0 &&
    audioRoute?.kind === 'wired';

  const srcCodec = (
    (isAudiophile && signalPath.sourceCodec && signalPath.sourceCodec !== 'Idle'
      ? signalPath.sourceCodec
      : song.suffix) || 'AUDIO'
  ).toUpperCase();
  const srcRate = isAudiophile && signalPath.sourceSampleRate > 0
    ? signalPath.sourceSampleRate
    : (song.samplingRate ?? 0);
  const srcBits = isAudiophile && signalPath.sourceBitDepth > 0
    ? signalPath.sourceBitDepth
    : (song.bitDepth ?? 0);
  const srcBitrate = isAudiophile && signalPath.sourceBitrateKbps > 0
    ? signalPath.sourceBitrateKbps
    : (song.bitRate ?? 0);
  const srcChannels = isAudiophile && signalPath.sourceChannels > 0
    ? signalPath.sourceChannels
    : (song.channelCount ?? 2);

  const outRate = isAudiophile ? (signalPath.outputSampleRate ?? 0) : 0;
  const outBits = isAudiophile ? (signalPath.outputBitDepth ?? 0) : 0;
  const outChannels = isAudiophile
    ? ((signalPath.outputChannels ?? 0) > 0 ? signalPath.outputChannels : srcChannels)
    : srcChannels;

  const sourceLocation = (() => {
    if (localKind === 'local' && localUri) {
      return isAudiophile && signalPath.sourcePathOrServer
        ? signalPath.sourcePathOrServer
        : localUri.replace(/^file:\/\//, '');
    }
    if ((localKind === 'cache' || localKind === 'download') && !song.url && auth?.serverUrl) {
      const host = serverHostLabel(auth.serverUrl);
      const kind = auth.serverType ? auth.serverType.toUpperCase() : 'SERVER';
      return `${kind} (${host})`;
    }
    if (localUri) {
      return localUri.replace(/^file:\/\//, '');
    }
    if (song.url) return t('Direct URL stream');
    const host = serverHostLabel(auth?.serverUrl);
    const kind = auth?.serverType ? auth.serverType.toUpperCase() : 'SERVER';
    return `${kind} (${host})`;
  })();

  const streamModeBadge = localKind === 'local'
    ? t('Local file')
    : localKind === 'download'
      ? t('Downloaded')
      : localKind === 'cache'
        ? t('Cached (Local)')
        : isTranscoded
          ? t('Transcoded ({rate} kbps)', { rate: target.bitRate })
          : t('DirectPlay / Original');

  const isUsbExclusiveActive =
    isAudiophile && signalPath.outputMode.toUpperCase().includes('USB EXCLUSIVE');
  const isUsbHalActive =
    isAudiophile && signalPath.outputMode.toUpperCase().includes('USB HAL');

  const sessionLabel = isUsbExclusiveActive
    ? 'USB Exclusive'
    : isAudiophile
      ? signalPath.outputMode
      : (() => {
          const sid = activeDefaultAudioSessionId();
          return sid ? `#${sid}` : t('Default Android Player');
        })();

  const look = audioRoute ? routeLook(audioRoute.kind) : null;
  const outputDeviceName = (() => {
    if (isRemote) return t('Remote renderer');
    if (isUsbExclusiveActive && connectedDac?.productName) return connectedDac.productName;
    if (isAudiophile && signalPath.outputDeviceName && signalPath.outputDeviceName !== '—') {
      return signalPath.outputDeviceName === 'Phone speaker'
        ? t('Phone speaker')
        : signalPath.outputDeviceName;
    }
    if (look) return audioRoute?.name || t(look.fallback);
    return t('Phone speaker');
  })();

  const uacTag = connectedDac?.uacVersion || signalPath.uacVersion || diagnostics.uacVersion;
  const outputModeLabel = isRemote
    ? 'REMOTE RENDERER'
    : isUsbExclusiveActive
      ? uacTag
        ? `USB Exclusive (${uacTag})`
        : 'USB Exclusive'
      : isAudiophile
        ? signalPath.outputMode
        : 'DEFAULT ANDROID PLAYER';

  const outputIconName: 'headset-outline' | 'bluetooth' | 'volume-high-outline' =
    isUsbExclusiveActive || (isUsbHalActive && signalPath.systemMixerBypassed)
      ? 'headset-outline'
      : audioRoute?.kind === 'bluetooth'
        ? 'bluetooth'
        : 'volume-high-outline';

  const lineColor = bitPerfectReal
    ? isLight ? 'rgba(21,128,61,0.45)' : 'rgba(34,197,94,0.45)'
    : isWarning
      ? isLight ? 'rgba(180,83,9,0.42)' : 'rgba(245,158,11,0.4)'
      : isLight ? 'rgba(15,23,42,0.16)' : 'rgba(255,255,255,0.14)';

  const badgeLabel = bitPerfectReal
    ? t('Bit-Perfect')
    : isWarning
      ? isTranscoded
        ? t('Transcoded')
        : t('Resampled')
      : isAudiophile
        ? t('Rust Core')
        : isRemote
          ? t('Remote')
          : t('Default Android Player');

  const feedbackHz = signalPath.feedbackRateHz > 0
    ? signalPath.feedbackRateHz
    : signalPath.feedbackHz;
  const volMapMode = isUsbExclusiveActive
    ? resolveActiveUsbVolumeMode(volumeControlMode, signalPath, connectedDac)
    : 'digital';
  const volDb =
    volMapMode === 'fixed_100'
      ? 0
      : isUsbExclusiveActive
        ? hardwareVolumeDb
        : (signalPath.digitalVolumeDb ?? 0);
  const volPct = dbToVolumePercent(volDb);

  const readbackDb =
    typeof signalPath.hardwareVolumeReadbackDb === 'number'
      ? signalPath.hardwareVolumeReadbackDb
      : null;

  const dspList = isAudiophile ? (signalPath.activeDspList ?? []) : [];
  const blockers = isAudiophile ? (signalPath.bitPerfectBlockers ?? []) : [];

  const decodingPrecisionLabel = !isAudiophile
    ? t('System / Default pipeline')
    : signalPath.decodingPrecision === 'Integer PCM'
      ? t('Integer PCM')
      : signalPath.decodingPrecision === '1-bit DSD'
        ? t('1-bit DSD')
        : t('64-bit Float');

  const negStatus = isAudiophile ? (signalPath.formatNegotiationStatus || 'waiting') : 'fallback';
  const negStatusLabel = negStatus === 'established'
    ? t('Established')
    : negStatus === 'fallback'
      ? t('Fallback')
      : t('Waiting');
  const negStatusAccent: 'green' | 'amber' | undefined =
    negStatus === 'established' ? 'green' : negStatus === 'fallback' ? 'amber' : undefined;

  const srcRateSummary = (() => {
    if (!isAudiophile || srcRate <= 0 || outRate <= 0) return '—';
    const srcK = Number.isInteger(srcRate / 1000) ? srcRate / 1000 : (srcRate / 1000).toFixed(1);
    const outK = Number.isInteger(outRate / 1000) ? outRate / 1000 : (outRate / 1000).toFixed(1);
    return `${srcK} kHz → ${outK} kHz`;
  })();
  const bitDepthArrow = (() => {
    if (!isAudiophile) return '—';
    if (signalPath.isRawDsd || signalPath.decodingPrecision === '1-bit DSD') {
      return t('Direct DSD');
    }
    if (srcBits <= 0 || outBits <= 0) return '—';
    if (outBits > srcBits && bitPerfectReal && signalPath.decodingPrecision === 'Integer PCM') {
      return `${srcBits}-bit → ${outBits}-bit (Zero-pad)`;
    }
    return `${srcBits} bits → ${outBits} bits`;
  })();
  const interpolationLabel =
    !isAudiophile || bitPerfectReal || srcRate === outRate || srcRate <= 0 || outRate <= 0
      ? '—'
      : t('Sinc resampler');
  const dacEndpointLabel =
    !isAudiophile || outBits <= 0
      ? '—'
      : signalPath.isRawDsd || signalPath.decodingPrecision === '1-bit DSD'
        ? t('Direct DSD')
        : `${outBits}-bit PCM`;

  const gainLabel =
    !isAudiophile || bitPerfectReal || !peqEnabled || Math.abs(peqPreampDb) < 0.05
      ? '0.0 dB'
      : `${peqPreampDb > 0 ? '+' : ''}${peqPreampDb.toFixed(1)} dB`;

  const volumeReadout = (() => {
    if (!isAudiophile) return t('Managed by Android mixer');
    const base =
      volMapMode === 'fixed_100'
        ? `${t('Current {pct}, max 100', { pct: 100 })}, 0.0 dB (${t('Fixed 100%')})`
        : `${t('Current {pct}, max 100', { pct: volPct })}, ${volDb.toFixed(1)} dB`;
    if (volMapMode === 'hardware_dac' && hwVolumeLocked) {
      return `${base} · ${t('Locked at 0.0 dB')}`;
    }
    if (volMapMode === 'hardware_dac' && readbackDb !== null) {
      return `${base} · ${t('Readback')} ${readbackDb.toFixed(1)} dB`;
    }
    return base;
  })();

  const urbErrors = signalPath.urbErrors ?? diagnostics.urbErrors ?? 0;
  const underruns = signalPath.underruns ?? diagnostics.underruns ?? 0;
  const transferStable = urbErrors === 0 && underruns === 0;
  const transferLabel = isUsbExclusiveActive
    ? `${transferStable ? t('Stable') : t('Degraded')} · ${urbErrors} ${t('URB err')} / ${underruns} underrun`
    : '—';

  const mixerBypassed = isAudiophile && !!signalPath.systemMixerBypassed;
  const systemVolumeText = !isAudiophile
    ? t('Managed by Android mixer')
    : !isUsbExclusiveActive
      ? (signalPath.digitalVolumeDb ?? 0) < -0.05
        ? `${t('System volume')} · ${volDb.toFixed(1)} dB`
        : t('System volume')
      : volMapMode === 'fixed_100'
        ? `${t('Fixed 100% (bypassed)')} · 100 / 100 · 0.0 dB`
        : volMapMode === 'hardware_dac'
          ? `${t('Mapped to DAC hardware volume')} · ${volPct} / 100 · ${volDb.toFixed(1)} dB`
          : `${t('Digital volume')} · ${volPct} / 100 · ${volDb.toFixed(1)} dB`;

  const mainTone: 'neutral' | 'green' | 'amber' = bitPerfectReal
    ? 'green'
    : isWarning
      ? 'amber'
      : 'neutral';

  return (
    <SheetModal
      visible={visible}
      onClosed={onClose}
      panEnabled={atTop}
      maxSheetHeight="88%"
      overSheet={() => <UsbVolumeHud inModal />}
    >
      {(close) => (
        <>
          <View style={styles.header}>
            <View style={styles.headerTitles}>
              <Text style={styles.title} numberOfLines={1}>{t('Audio signal path')}</Text>
              <Text style={styles.subtitle} numberOfLines={1}>
                {song.title}
              </Text>
            </View>
            <View
              style={[
                styles.statusBadge,
                bitPerfectReal && styles.statusBadgeGreen,
                isWarning && styles.statusBadgeAmber,
              ]}
            >
              <Text
                numberOfLines={1}
                style={[
                  styles.statusBadgeText,
                  bitPerfectReal && styles.accentGreen,
                  isWarning && styles.accentAmber,
                ]}
              >
                {badgeLabel}
              </Text>
            </View>
          </View>

          <ScrollView
            showsVerticalScrollIndicator={false}
            onScroll={(e) => setAtTop(e.nativeEvent.contentOffset.y <= 4)}
            scrollEventThrottle={16}
            contentContainerStyle={styles.scrollContent}
          >
            {/* 1. Source */}
            <StageBlock
              icon="musical-notes-outline"
              title={t('Source')}
              tone="neutral"
              lineColor={lineColor}
            >
              <TimelineRow label={t('Source')} value={sourceLocation} />
              <TimelineRow
                label={t('Stream mode')}
                value={streamModeBadge}
                accent={isTranscoded ? 'amber' : 'green'}
              />
              <TimelineRow label={t('Codec')} value={srcCodec} />
              <TimelineRow label={t('Sample rate')} value={fmtHz(srcRate)} />
              <TimelineRow label={t('Bit depth')} value={srcBits > 0 ? `${srcBits}-bit` : '—'} />
              <TimelineRow label={t('Bitrate')} value={srcBitrate > 0 ? `${srcBitrate} kbps` : '—'} />
              <TimelineRow label={t('Channels')} value={t('{n} ch', { n: srcChannels })} />
            </StageBlock>

            {/* 2. Resonus Core */}
            <StageBlock
              icon="disc-outline"
              title="Resonus Core"
              tone={mainTone}
              lineColor={lineColor}
            >
              <TimelineRow
                label={t('Decoder')}
                value={
                  isAudiophile
                    ? t('Rust Audio Core')
                    : isRemote
                      ? t('Remote Renderer')
                      : t('Default Android Player')
                }
                accent={isAudiophile ? 'green' : undefined}
              />
              <TimelineRow label={t('Audio session')} value={sessionLabel} />
              <TimelineRow
                label={t('Decoding precision')}
                value={decodingPrecisionLabel}
                accent={
                  isAudiophile &&
                  (signalPath.decodingPrecision === 'Integer PCM' ||
                    signalPath.decodingPrecision === '1-bit DSD')
                    ? 'green'
                    : undefined
                }
              />
            </StageBlock>

            {/* 3. Playback Stream */}
            <StageBlock
              icon="pulse-outline"
              title={t('Playback stream')}
              tone={mainTone}
              lineColor={lineColor}
            >
              <TimelineRow label={t('Sample rate')} value={fmtHz(srcRate)} />
              <TimelineRow label={t('Bitrate')} value={srcBitrate > 0 ? `${srcBitrate} kbps` : '—'} />
              <TimelineRow label={t('Channels')} value={t('{n} ch', { n: srcChannels })} />
            </StageBlock>

            {/* 4. Sample rate conversion */}
            <StageBlock
              icon="swap-horizontal-outline"
              title={t('Sample rate conversion')}
              tone={
                negStatus === 'established' && !isWarning
                  ? 'green'
                  : negStatus === 'fallback' || isWarning
                    ? 'amber'
                    : 'neutral'
              }
              lineColor={lineColor}
            >
              <TimelineRow
                label={t('Sample rate')}
                value={srcRateSummary}
                accent={
                  isAudiophile && srcRate > 0 && outRate > 0
                    ? srcRate === outRate
                      ? 'green'
                      : 'amber'
                    : undefined
                }
              />
              <TimelineRow label={t('Interpolation')} value={interpolationLabel} />
              <TimelineRow
                label={t('Bit depth')}
                value={bitDepthArrow}
                accent={
                  isAudiophile && outBits > 0 && srcBits > 0
                    ? outBits >= srcBits
                      ? 'green'
                      : 'amber'
                    : undefined
                }
              />
              <TimelineRow
                label={t('DAC endpoint')}
                value={dacEndpointLabel}
                accent={bitPerfectReal ? 'green' : undefined}
              />
              <TimelineRow label={t('Channels')} value={t('{n} ch', { n: outChannels })} />
              <TimelineRow label={t('Status')} value={negStatusLabel} accent={negStatusAccent} />
            </StageBlock>

            {/* 5. DSP */}
            <StageBlock
              icon="options-outline"
              title="DSP"
              tone={bitPerfectReal ? 'green' : isAudiophile && blockers.length > 0 ? 'amber' : 'neutral'}
              lineColor={lineColor}
            >
              <TimelineRow
                label={t('DSP mode')}
                value={
                  !isAudiophile
                    ? t('System / Default pipeline')
                    : bitPerfectReal || dspList.length === 0
                      ? t('Bypass')
                      : dspList.join(' · ')
                }
                accent={bitPerfectReal ? 'green' : isWarning ? 'amber' : undefined}
              />
              {isAudiophile && dspList.length > 0 ? (
                <View style={styles.pillWrap}>
                  {dspList.map((item) => (
                    <View key={item} style={styles.dspPill}>
                      <Text style={styles.dspPillText}>{item}</Text>
                    </View>
                  ))}
                </View>
              ) : null}
              <TimelineRow label={t('Gain')} value={gainLabel} />
              <TimelineRow
                label={t('Volume')}
                value={volumeReadout}
                accent={hwVolumeLocked ? 'amber' : undefined}
              />
              {volMapMode === 'digital' && isUsbExclusiveActive && !signalPath.hasHardwareVolume ? (
                <TimelineRow label={t('DAC hardware volume')} value={t('Unsupported')} />
              ) : null}
              <TimelineRow
                label={t('Bit-Perfect requirements')}
                value={
                  !isAudiophile
                    ? t('Inactive')
                    : bitPerfectReal
                      ? t('Met')
                      : t('Not met')
                }
                accent={bitPerfectReal ? 'green' : isAudiophile ? 'amber' : undefined}
              />
              {isAudiophile && !bitPerfectReal && blockers.length > 0 ? (
                <View style={styles.pillWrap}>
                  {blockers.map((item) => (
                    <View key={item} style={[styles.dspPill, styles.blockerPill]}>
                      <Text style={[styles.dspPillText, styles.accentAmber]}>
                        {localizeBlocker(t, item)}
                      </Text>
                    </View>
                  ))}
                </View>
              ) : null}
            </StageBlock>

            {/* 6. Output */}
            <StageBlock
              icon={outputIconName}
              title={t('Output')}
              tone={mainTone}
              lineColor={lineColor}
              isLast
            >
              <TimelineRow
                label={t('Audio output mode')}
                value={outputModeLabel}
                accent={bitPerfectReal ? 'green' : undefined}
              />
              <TimelineRow
                label={t('State')}
                value={effectivePlaying ? t('Running') : t('Paused')}
                accent={effectivePlaying ? 'green' : undefined}
              />
              <TimelineRow label="DAC" value={outputDeviceName} />
              {isPassiveAnalogAdapter && !isAudiophile ? (
                <TimelineRow
                  label={t('USB DAC')}
                  value={t('Passive analog adapter (no USB DAC chip)')}
                  accent="amber"
                />
              ) : null}
              {isUsbExclusiveActive ? (
                <>
                  <TimelineRow
                    label={t('Transfer status')}
                    value={transferLabel}
                    accent={transferStable ? 'green' : 'amber'}
                  />
                  <TimelineRow
                    label={t('Buffer waterline')}
                    value={`${signalPath.bufferWaterlineMs ?? 0} ms`}
                  />
                  <TimelineRow
                    label={t('Feedback clock')}
                    value={
                      signalPath.feedbackStale
                        ? feedbackHz > 0
                          ? `${feedbackHz.toFixed(2)} Hz · ${t('Stale (>2s)')}`
                          : t('Stale (>2s · nominal fallback)')
                        : feedbackHz > 0
                          ? `${feedbackHz.toFixed(2)} Hz`
                          : '—'
                    }
                    accent={signalPath.feedbackStale ? 'amber' : undefined}
                  />
                </>
              ) : null}
              <TimelineRow
                label={t('Transport')}
                value={
                  isUsbExclusiveActive
                    ? 'Isochronous USB transfer / usbdevfs'
                    : isAudiophile
                      ? signalPath.outputBackend || '—'
                      : t('Default Android Player')
                }
              />
              <TimelineRow
                label={t('System mixer')}
                value={mixerBypassed ? t('Bypassed') : t('Android mixer')}
                accent={mixerBypassed ? 'green' : 'amber'}
              />
              <TimelineRow
                label={t('System volume')}
                value={systemVolumeText}
                accent={isAudiophile && volMapMode !== 'digital' ? 'green' : undefined}
              />
            </StageBlock>

            <View style={styles.actionsRow}>
              <Pressable
                onPress={() => close(() => router.push('/settings/audio-engine'))}
                style={({ pressed }) => [styles.actionBtn, styles.actionGrow, pressed && { opacity: 0.78 }]}
              >
                <Icon name="settings-outline" size={16} color={isLight ? '#1F2937' : '#E5E7EB'} />
                <Text style={styles.actionText} numberOfLines={1}>{t('Audio Engine & USB DAC')}</Text>
              </Pressable>
              <Pressable
                onPress={() => {
                  copyDiagnosticsLog();
                  toast(t('Diagnostics log copied'));
                }}
                style={({ pressed }) => [styles.actionBtn, styles.actionCopy, pressed && { opacity: 0.78 }]}
              >
                <Icon name="duplicate" size={16} color={isLight ? '#1F2937' : '#E5E7EB'} />
                <Text style={styles.actionText} numberOfLines={1}>{t('Copy log')}</Text>
              </Pressable>
            </View>
          </ScrollView>
        </>
      )}
    </SheetModal>
  );
}

export function GlobalSignalPathSheet() {
  const open = useAudiophile((s) => s.signalSheetOpen);
  const setOpen = useAudiophile((s) => s.setSignalSheetOpen);
  const song = usePlayerStore((s) => s.queue[s.index] ?? null);
  if (!song || !open) return null;
  return <SignalPathSheet visible={open} song={song} onClose={() => setOpen(false)} />;
}

const styles = themed((c) => {
  const isLight = c.onInverse === '#FFFFFF';
  return {
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.sm,
      marginBottom: spacing.md,
    },
    headerTitles: {
      flex: 1,
      minWidth: 0,
      gap: 2,
    },
    title: {
      color: c.text,
      fontSize: fontSize.lg,
      fontWeight: '700',
    },
    subtitle: {
      color: c.textSecondary,
      fontSize: fontSize.xs,
    },
    statusBadge: {
      maxWidth: '46%',
      flexShrink: 1,
      paddingHorizontal: spacing.sm + 2,
      paddingVertical: 4,
      borderRadius: radius.pill,
      backgroundColor: isLight ? 'rgba(15,23,42,0.06)' : 'rgba(255,255,255,0.09)',
      borderWidth: 0.5,
      borderColor: isLight ? 'rgba(15,23,42,0.14)' : 'rgba(255,255,255,0.16)',
    },
    statusBadgeGreen: {
      backgroundColor: isLight ? 'rgba(21,128,61,0.12)' : 'rgba(34,197,94,0.16)',
      borderColor: isLight ? 'rgba(21,128,61,0.4)' : 'rgba(34,197,94,0.45)',
    },
    statusBadgeAmber: {
      backgroundColor: isLight ? 'rgba(180,83,9,0.12)' : 'rgba(245,158,11,0.16)',
      borderColor: isLight ? 'rgba(180,83,9,0.38)' : 'rgba(245,158,11,0.45)',
    },
    statusBadgeText: {
      color: c.text,
      fontSize: fontSize.xs,
      fontWeight: '600',
    },
    scrollContent: {
      paddingBottom: spacing.lg,
    },
    stageRow: {
      flexDirection: 'row',
      alignItems: 'stretch',
      gap: spacing.sm + 4,
    },
    rail: {
      width: 28,
      alignItems: 'center',
    },
    node: {
      width: 28,
      height: 28,
      borderRadius: 14,
      alignItems: 'center',
      justifyContent: 'center',
      borderWidth: 1,
    },
    nodeNeutral: {
      backgroundColor: isLight ? 'rgba(15,23,42,0.05)' : 'rgba(255,255,255,0.06)',
      borderColor: isLight ? 'rgba(15,23,42,0.16)' : 'rgba(255,255,255,0.16)',
    },
    nodeGreen: {
      backgroundColor: isLight ? 'rgba(21,128,61,0.12)' : 'rgba(34,197,94,0.14)',
      borderColor: isLight ? 'rgba(21,128,61,0.42)' : 'rgba(34,197,94,0.48)',
    },
    nodeAmber: {
      backgroundColor: isLight ? 'rgba(180,83,9,0.12)' : 'rgba(245,158,11,0.14)',
      borderColor: isLight ? 'rgba(180,83,9,0.42)' : 'rgba(245,158,11,0.48)',
    },
    connector: {
      width: 1.5,
      flex: 1,
      minHeight: 14,
      marginVertical: 3,
      borderRadius: 1,
    },
    stageBody: {
      flex: 1,
      paddingBottom: spacing.sm + 2,
    },
    stageTitle: {
      color: c.text,
      fontSize: fontSize.sm,
      fontWeight: '700',
      marginTop: 4,
      marginBottom: 6,
    },
    stageRows: {
      gap: 4,
    },
    stageDivider: {
      height: 0.5,
      backgroundColor: isLight ? 'rgba(15,23,42,0.1)' : 'rgba(255,255,255,0.08)',
      marginTop: spacing.sm + 2,
    },
    kvRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      justifyContent: 'space-between',
      gap: spacing.sm,
    },
    kvLabel: {
      color: c.textSecondary,
      fontSize: fontSize.xs,
      flexShrink: 0,
    },
    kvValue: {
      color: c.text,
      fontSize: fontSize.xs,
      fontWeight: '500',
      textAlign: 'right',
      flexShrink: 1,
      fontVariant: ['tabular-nums'],
    },
    accentGreen: {
      color: isLight ? '#15803D' : '#4ADE80',
    },
    accentAmber: {
      color: isLight ? '#B45309' : '#FBBF24',
    },
    pillWrap: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 6,
      marginTop: 2,
    },
    dspPill: {
      paddingHorizontal: spacing.sm,
      paddingVertical: 2,
      borderRadius: radius.sm,
      backgroundColor: isLight ? 'rgba(15,23,42,0.06)' : 'rgba(255,255,255,0.08)',
    },
    blockerPill: {
      backgroundColor: isLight ? 'rgba(180,83,9,0.1)' : 'rgba(245,158,11,0.14)',
      borderWidth: 0.5,
      borderColor: isLight ? 'rgba(180,83,9,0.34)' : 'rgba(245,158,11,0.38)',
    },
    dspPillText: {
      color: c.textSecondary,
      fontSize: 11,
    },
    actionsRow: {
      flexDirection: 'row',
      gap: spacing.sm,
      marginTop: spacing.md,
    },
    actionBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.xs + 2,
      minHeight: 42,
      paddingVertical: spacing.sm,
      paddingHorizontal: spacing.md,
      borderRadius: radius.md,
      backgroundColor: isLight ? 'rgba(15,23,42,0.07)' : 'rgba(255,255,255,0.08)',
    },
    actionGrow: {
      flex: 1,
      minWidth: 0,
    },
    actionCopy: {
      flexShrink: 0,
    },
    actionText: {
      flexShrink: 1,
      color: c.text,
      fontSize: fontSize.xs,
      fontWeight: '600',
    },
  };
});
