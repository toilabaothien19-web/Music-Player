/**
 * Salt Player + UAPP inspired vertical timeline bottom sheet displaying the real-time
 * audio signal path: Source Audio Information → Audio Core & DSP → Digital Signal Output.
 */
import { useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';

import { type Song } from '@/api/subsonic';
import Icon from '@/components/Icon';
import { SheetModal } from '@/components/SheetModal';
import { useAudioRoute } from '@/hooks/useAudioRoute';
import { type TFunction, useT } from '@/i18n';
import { resolveTranscodeFormat, transcodeTarget, usbContainerFormat } from '@/lib/audioQuality';
import { routeLook } from '@/lib/audioRouteTypes';
import { dbToVolumePercent, useAudiophile } from '@/store/audiophile';
import { useAuthStore } from '@/store/auth';
import { useNetworkType } from '@/store/networkType';
import { activeDefaultAudioSessionId, localSourceFor, localSourceKindFor, usePlayerStore } from '@/store/player';
import { useSettings } from '@/store/settings';
import { useToast } from '@/store/toast';
import { fontSize, radius, spacing, themed } from '@/theme';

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

export function SignalPathSheet({
  visible,
  song,
  onClose,
}: {
  visible: boolean;
  song: Song;
  onClose: () => void;
}) {
  const t = useT();
  const router = useRouter();
  const toast = useToast((s) => s.show);
  const [atTop, setAtTop] = useState(true);

  const playbackEngine = usePlayerStore((s) => s.playbackEngine);
  const outputMode = useAudiophile((s) => s.outputMode);
  const detectedDacs = useAudiophile((s) => s.detectedDacs);
  const signalPath = useAudiophile((s) => s.signalPath);
  const diagnostics = useAudiophile((s) => s.diagnostics);
  const connectedDac = useAudiophile((s) => s.connectedDac);
  const hardwareVolumeDb = useAudiophile((s) => s.hardwareVolumeDb);
  const refreshTelemetry = useAudiophile((s) => s.refreshTelemetry);
  const copyDiagnosticsLog = useAudiophile((s) => s.copyDiagnosticsLog);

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
    if (!visible) return;
    refreshTelemetry();
    const timer = setInterval(refreshTelemetry, 1000);
    return () => clearInterval(timer);
  }, [visible, refreshTelemetry]);

  const isAudiophile = playbackEngine === 'audiophile';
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
    ? t('USB Exclusive FD (usbdevfs)')
    : isAudiophile
      ? signalPath.audioSessionId > 0
        ? `#${signalPath.audioSessionId}`
        : t('Native direct stream')
      : (() => {
          const sid = activeDefaultAudioSessionId();
          return sid ? `#${sid}` : '—';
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

  const outputModeLabel = isRemote
    ? 'REMOTE RENDERER'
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
    ? 'rgba(34,197,94,0.55)'
    : isWarning
      ? 'rgba(245,158,11,0.45)'
      : 'rgba(255,255,255,0.16)';

  const nodeToneStyle = bitPerfectReal
    ? styles.nodeGreen
    : isWarning
      ? styles.nodeAmber
      : styles.nodeNeutral;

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
  const volMapMode =
    signalPath.volumeMappingMode || (isUsbExclusiveActive ? 'hardware_dac' : 'digital');
  const volDb =
    volMapMode === 'fixed_100'
      ? 0
      : volMapMode === 'digital'
        ? (signalPath.digitalVolumeDb ?? 0)
        : isUsbExclusiveActive
          ? (signalPath.hardwareVolumeDb ?? hardwareVolumeDb)
          : hardwareVolumeDb;
  const volPct = dbToVolumePercent(volDb);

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

  const rateMatchInfo: { text: string; accent?: 'green' | 'amber' } = (() => {
    if (!isAudiophile || srcRate <= 0 || outRate <= 0) {
      return { text: '—' };
    }
    if (srcRate === outRate) {
      return {
        text: t('Matched: {rate} Hz', { rate: outRate.toLocaleString() }),
        accent: 'green',
      };
    }
    return {
      text: t('Resampled: {src} Hz → {out} Hz', {
        src: srcRate.toLocaleString(),
        out: outRate.toLocaleString(),
      }),
      accent: 'amber',
    };
  })();

  const bitMatchInfo: { text: string; accent?: 'green' | 'amber' } = (() => {
    if (!isAudiophile) return { text: '—' };
    if (signalPath.isRawDsd || signalPath.decodingPrecision === '1-bit DSD') {
      return { text: t('Direct DSD'), accent: 'green' };
    }
    if (srcBits <= 0 || outBits <= 0) return { text: '—' };
    if (outBits > srcBits) {
      return {
        text: t('Container padded: {src}-bit source / {dac}-bit DAC', {
          src: srcBits,
          dac: outBits,
        }),
        accent: 'green',
      };
    }
    if (outBits === srcBits) {
      return { text: t('Matched: {bits}-bit', { bits: outBits }), accent: 'green' };
    }
    return {
      text: t('Truncated: {src}-bit → {dac}-bit', { src: srcBits, dac: outBits }),
      accent: 'amber',
    };
  })();

  const dacFormatLabel =
    isAudiophile && outRate > 0 && outBits > 0
      ? t('{rate} Hz · {ch} ch · {bits}-bit', {
          rate: outRate.toLocaleString(),
          ch: outChannels,
          bits: outBits,
        })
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

  return (
    <SheetModal
      visible={visible}
      onClosed={onClose}
      panEnabled={atTop}
      maxSheetHeight="88%"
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
        {/* Stage 1: Source Audio Information */}
        <View style={styles.stageRow}>
          <View style={styles.rail}>
            <View style={[styles.node, styles.nodeNeutral]}>
              <Icon name="musical-notes-outline" size={18} color="#E5E7EB" />
            </View>
            <View style={[styles.connector, { backgroundColor: lineColor }]} />
          </View>
          <View style={styles.card}>
            <Text style={styles.cardTitle}>{t('Source audio information')}</Text>
            <TimelineRow label={t('Source')} value={sourceLocation} />
            <TimelineRow
              label={t('Stream mode')}
              value={streamModeBadge}
              accent={isTranscoded ? 'amber' : 'green'}
            />
            <TimelineRow label={t('Codec')} value={srcCodec} />
            <TimelineRow label={t('Sample rate')} value={fmtHz(srcRate)} />
            <TimelineRow label={t('Bit depth')} value={srcBits > 0 ? `${srcBits}-bit` : '—'} />
            <TimelineRow
              label={t('Bitrate')}
              value={srcBitrate > 0 ? `${srcBitrate} kbps` : '—'}
            />
            <TimelineRow
              label={t('Channels')}
              value={t('{n} Channels', { n: srcChannels })}
            />
          </View>
        </View>

        {/* Stage 2: Audio Core & DSP */}
        <View style={styles.stageRow}>
          <View style={styles.rail}>
            <View style={[styles.node, nodeToneStyle]}>
              <Icon
                name="disc-outline"
                size={18}
                color={bitPerfectReal ? '#4ADE80' : isWarning ? '#FBBF24' : '#E5E7EB'}
              />
            </View>
            <View style={[styles.connector, { backgroundColor: lineColor }]} />
          </View>
          <View style={styles.card}>
            <Text style={styles.cardTitle}>{t('Audio core & DSP')}</Text>
            <TimelineRow
              label={t('Engine')}
              value={
                isAudiophile
                  ? t('Rust Audio Core')
                  : isRemote
                    ? t('Remote Renderer')
                    : t('Default Android Player')
              }
              accent={isAudiophile ? 'green' : undefined}
            />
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
            <TimelineRow
              label={t('Bit-Perfect requirements')}
              value={
                !isAudiophile
                  ? t('Inactive')
                  : bitPerfectReal
                    ? t('Active (100% bypassed)')
                    : t('Inactive')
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
            <TimelineRow
              label={t('DSP mode')}
              value={
                !isAudiophile
                  ? t('System / Default pipeline')
                  : bitPerfectReal
                    ? t('Bit-Perfect Bypass')
                    : dspList.length > 0
                      ? dspList.join(' · ')
                      : signalPath.dspStatus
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
            <TimelineRow label={t('Audio session')} value={sessionLabel} />
          </View>
        </View>

        {/* Stage 3: Format Negotiation */}
        <View style={styles.stageRow}>
          <View style={styles.rail}>
            <View
              style={[
                styles.node,
                negStatus === 'established' && !isWarning
                  ? styles.nodeGreen
                  : negStatus === 'fallback' || isWarning
                    ? styles.nodeAmber
                    : styles.nodeNeutral,
              ]}
            >
              <Icon
                name="swap-horizontal-outline"
                size={18}
                color={
                  negStatus === 'established' && !isWarning
                    ? '#4ADE80'
                    : negStatus === 'fallback' || isWarning
                      ? '#FBBF24'
                      : '#E5E7EB'
                }
              />
            </View>
            <View style={[styles.connector, { backgroundColor: lineColor }]} />
          </View>
          <View style={styles.card}>
            <Text style={styles.cardTitle}>{t('Format negotiation')}</Text>
            <TimelineRow
              label={t('Status')}
              value={negStatusLabel}
              accent={negStatusAccent}
            />
            <TimelineRow
              label={t('Sample rate match')}
              value={rateMatchInfo.text}
              accent={rateMatchInfo.accent}
            />
            <TimelineRow
              label={t('Bit depth match')}
              value={bitMatchInfo.text}
              accent={bitMatchInfo.accent}
            />
            <TimelineRow
              label={t('DAC format')}
              value={dacFormatLabel}
              accent={bitPerfectReal ? 'green' : undefined}
            />
          </View>
        </View>

        {/* Stage 4: Digital Signal Output */}
        <View style={styles.stageRow}>
          <View style={styles.rail}>
            <View style={[styles.node, nodeToneStyle]}>
              <Icon
                name={outputIconName}
                size={18}
                color={bitPerfectReal ? '#4ADE80' : isWarning ? '#FBBF24' : '#E5E7EB'}
              />
            </View>
          </View>
          <View style={[styles.card, { marginBottom: spacing.md }]}>
            <Text style={styles.cardTitle}>{t('Digital signal output')}</Text>
            <TimelineRow
              label={t('Audio output mode')}
              value={outputModeLabel}
              accent={bitPerfectReal ? 'green' : undefined}
            />
            <TimelineRow label={t('Output device')} value={outputDeviceName} />
            {isPassiveAnalogAdapter && !isAudiophile ? (
              <TimelineRow
                label={t('USB DAC')}
                value={t('Passive analog adapter (no USB DAC chip)')}
                accent="amber"
              />
            ) : null}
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
            <TimelineRow
              label={t('Output format')}
              value={
                isAudiophile && outRate > 0
                  ? usbContainerFormat(
                      t,
                      outRate,
                      srcBits,
                      outBits,
                      bitPerfectReal,
                    ) || t('Managed by Android mixer')
                  : t('Managed by Android mixer')
              }
              accent={bitPerfectReal ? 'green' : isWarning ? 'amber' : undefined}
            />
            {isUsbExclusiveActive ? (
              <>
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
                {volMapMode === 'digital' ? (
                  <>
                    <TimelineRow
                      label={t('Digital volume')}
                      value={`${volPct} / 100 · ${volDb.toFixed(1)} dB`}
                    />
                    {!signalPath.hasHardwareVolume ? (
                      <TimelineRow
                        label={t('DAC hardware volume')}
                        value={t('Unsupported')}
                      />
                    ) : null}
                  </>
                ) : (
                  <TimelineRow
                    label={t('Hardware volume')}
                    value={`${volPct} / 100 · ${volDb.toFixed(1)} dB`}
                  />
                )}
                <TimelineRow
                  label={t('URB errors')}
                  value={`${signalPath.urbErrors ?? diagnostics.urbErrors ?? 0}`}
                  accent={(signalPath.urbErrors ?? 0) > 0 ? 'amber' : 'green'}
                />
              </>
            ) : null}
          </View>
        </View>

        <View style={styles.actionsGroup}>
          <Pressable
            onPress={() => close(() => router.push('/settings/usb-exclusive'))}
            style={({ pressed }) => [styles.actionBtn, styles.actionPrimary, pressed && { opacity: 0.78 }]}
          >
            <Icon name="hardware-chip-outline" size={16} color="#4ADE80" />
            <Text style={styles.actionText} numberOfLines={1}>{t('USB Exclusive Mode')}</Text>
          </Pressable>
          <View style={styles.actionsRow}>
            <Pressable
              onPress={() => close(() => router.push('/settings/audio-engine'))}
              style={({ pressed }) => [styles.actionBtn, styles.actionGrow, pressed && { opacity: 0.78 }]}
            >
              <Icon name="settings-outline" size={16} color="#E5E7EB" />
              <Text style={styles.actionText} numberOfLines={1}>{t('Audio Engine & USB DAC')}</Text>
            </Pressable>
            <Pressable
              onPress={() => {
                copyDiagnosticsLog();
                toast(t('Diagnostics log copied'));
              }}
              style={({ pressed }) => [styles.actionBtn, styles.actionCopy, pressed && { opacity: 0.78 }]}
            >
              <Icon name="duplicate" size={16} color="#E5E7EB" />
              <Text style={styles.actionText} numberOfLines={1}>{t('Copy log')}</Text>
            </Pressable>
          </View>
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

const styles = themed(() => ({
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
    color: '#F9FAFB',
    fontSize: fontSize.lg,
    fontWeight: '700',
  },
  subtitle: {
    color: '#9CA3AF',
    fontSize: fontSize.xs,
  },
  statusBadge: {
    maxWidth: '46%',
    flexShrink: 1,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: 4,
    borderRadius: radius.pill,
    backgroundColor: 'rgba(255,255,255,0.09)',
    borderWidth: 0.5,
    borderColor: 'rgba(255,255,255,0.16)',
  },
  statusBadgeGreen: {
    backgroundColor: 'rgba(34,197,94,0.16)',
    borderColor: 'rgba(34,197,94,0.45)',
  },
  statusBadgeAmber: {
    backgroundColor: 'rgba(245,158,11,0.16)',
    borderColor: 'rgba(245,158,11,0.45)',
  },
  statusBadgeText: {
    color: '#E5E7EB',
    fontSize: fontSize.xs,
    fontWeight: '600',
  },
  scrollContent: {
    paddingBottom: spacing.lg,
  },
  stageRow: {
    flexDirection: 'row',
    alignItems: 'stretch',
    gap: spacing.md,
  },
  rail: {
    width: 36,
    alignItems: 'center',
  },
  node: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
  },
  nodeNeutral: {
    backgroundColor: 'rgba(255,255,255,0.07)',
    borderColor: 'rgba(255,255,255,0.18)',
  },
  nodeGreen: {
    backgroundColor: 'rgba(34,197,94,0.14)',
    borderColor: 'rgba(34,197,94,0.5)',
  },
  nodeAmber: {
    backgroundColor: 'rgba(245,158,11,0.14)',
    borderColor: 'rgba(245,158,11,0.5)',
  },
  connector: {
    width: 2,
    flex: 1,
    minHeight: 16,
    marginVertical: 4,
    borderRadius: 1,
  },
  card: {
    flex: 1,
    backgroundColor: 'rgba(255,255,255,0.05)',
    borderRadius: radius.md,
    borderWidth: 0.5,
    borderColor: 'rgba(255,255,255,0.09)',
    padding: spacing.md,
    marginBottom: spacing.sm + 4,
    gap: 6,
  },
  cardTitle: {
    color: '#F3F4F6',
    fontSize: fontSize.sm,
    fontWeight: '700',
    marginBottom: 2,
  },
  kvRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  kvLabel: {
    color: '#9CA3AF',
    fontSize: fontSize.xs,
    flexShrink: 0,
  },
  kvValue: {
    color: '#E5E7EB',
    fontSize: fontSize.xs,
    fontWeight: '500',
    textAlign: 'right',
    flexShrink: 1,
    fontVariant: ['tabular-nums'],
  },
  accentGreen: {
    color: '#4ADE80',
  },
  accentAmber: {
    color: '#FBBF24',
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
    backgroundColor: 'rgba(255,255,255,0.08)',
  },
  blockerPill: {
    backgroundColor: 'rgba(245,158,11,0.14)',
    borderWidth: 0.5,
    borderColor: 'rgba(245,158,11,0.38)',
  },
  dspPillText: {
    color: '#D1D5DB',
    fontSize: 11,
  },
  actionsGroup: {
    gap: spacing.sm,
    marginTop: spacing.xs,
  },
  actionsRow: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  actionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs + 2,
    minHeight: 44,
    paddingVertical: spacing.sm + 2,
    paddingHorizontal: spacing.md,
    borderRadius: radius.md,
    backgroundColor: 'rgba(255,255,255,0.08)',
  },
  actionPrimary: {
    width: '100%',
    backgroundColor: 'rgba(34,197,94,0.18)',
    borderWidth: 0.5,
    borderColor: 'rgba(34,197,94,0.45)',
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
    color: '#FFFFFF',
    fontSize: fontSize.xs,
    fontWeight: '600',
  },
}));
