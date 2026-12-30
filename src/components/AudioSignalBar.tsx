/**
 * Compact live signal bar displayed on the Now Playing screen right above the SeekBar.
 *
 * Shows the actual output path & rate alongside the source file specs in real time
 * (e.g. `USB Exclusive (Bit-Perfect): 96 kHz 24-bit · File: FLAC 96 kHz 24-bit 2840 kbps`).
 * Tapping opens the vertical timeline Signal Path bottom sheet.
 */
import { useEffect } from 'react';
import { Pressable, Text, View } from 'react-native';

import { type Song } from '@/api/subsonic';
import Icon from '@/components/Icon';
import { useAudioRoute } from '@/hooks/useAudioRoute';
import { useT } from '@/i18n';
import { resolveTranscodeFormat, transcodeTarget, usbContainerFormat } from '@/lib/audioQuality';
import { useAudiophile } from '@/store/audiophile';
import { useAuthStore } from '@/store/auth';
import { useNetworkType } from '@/store/networkType';
import { localSourceFor, usePlayerStore } from '@/store/player';
import { useSettings } from '@/store/settings';
import { fontSize, radius, spacing, themed } from '@/theme';

function fmtKhz(hz: number): string {
  if (!hz || hz <= 0) return '';
  const khz = hz / 1000;
  return Number.isInteger(khz) ? `${khz} kHz` : `${khz.toFixed(1)} kHz`;
}

function routeShortTag(kind: string | undefined): string {
  if (kind === 'bluetooth') return 'BT';
  if (kind === 'wired') return 'Wired';
  if (kind === 'car') return 'Car';
  return '';
}

function shortOutputLabel(mode: string, bitPerfectActive: boolean, routeTag: string): string {
  const upper = mode.toUpperCase();
  let base = 'Default';
  if (upper.includes('USB EXCLUSIVE')) base = 'USB Exclusive';
  else if (upper.includes('ANDROID 14+ BIT-PERFECT')) base = 'Android 14+ USB HAL';
  else if (upper.includes('DIRECT')) base = 'Direct';
  else if (upper.includes('AAUDIO')) base = 'AAudio';
  else if (upper.includes('OPENSL')) base = 'OpenSL ES';
  else if (upper.includes('AUDIOTRACK')) base = 'AudioTrack';
  else if (upper.includes('REMOTE')) base = 'Remote';

  if (bitPerfectActive) return `${base} (Bit-Perfect)`;
  if (routeTag && !upper.includes('USB')) return `${base} (${routeTag})`;
  return base;
}

export function AudioSignalBar({
  song,
  onPress,
}: {
  song: Song;
  onPress: () => void;
}) {
  const t = useT();
  const playbackEngine = usePlayerStore((s) => s.playbackEngine);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const signalPath = useAudiophile((s) => s.signalPath);
  const connectedDac = useAudiophile((s) => s.connectedDac);
  const outputMode = useAudiophile((s) => s.outputMode);
  const refreshTelemetry = useAudiophile((s) => s.refreshTelemetry);
  const audioRoute = useAudioRoute();

  const cellular = useNetworkType((s) => s.cellular);
  const maxBitRate = useSettings((s) => (cellular ? s.maxBitRateCellular : s.maxBitRate));
  const rawFormat = useSettings((s) => (cellular ? s.streamFormatCellular : s.streamFormat));
  const streamFormat = resolveTranscodeFormat(maxBitRate, rawFormat, cellular);
  const losslessOnly = useSettings((s) => s.streamLosslessOnly);
  useSettings((s) => s.preferDownloads);
  useAuthStore((s) => s.offline);

  useEffect(() => {
    refreshTelemetry();
    if (playbackEngine !== 'audiophile' || !isPlaying) return;
    const id = setInterval(refreshTelemetry, 1500);
    return () => clearInterval(id);
  }, [song.id, playbackEngine, isPlaying, connectedDac?.vidPid, outputMode, refreshTelemetry]);

  const localUri = localSourceFor(song);
  const isAudiophile = playbackEngine === 'audiophile';
  const target = transcodeTarget(song, maxBitRate, streamFormat, losslessOnly);
  const isTranscoded = !isAudiophile && !localUri && !song.url && target.bitRate > 0;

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

  const fileParts = [srcCodec];
  if (srcRate > 0) fileParts.push(fmtKhz(srcRate));
  if (srcBits > 0) fileParts.push(`${srcBits}-bit`);
  if (srcBitrate > 0) fileParts.push(`${srcBitrate} kbps`);
  const fileText = fileParts.join(' ');

  const routeTag = routeShortTag(audioRoute?.kind);
  const outRate = isAudiophile ? signalPath.outputSampleRate : 0;
  const outBits = isAudiophile ? signalPath.outputBitDepth : 0;
  const bitPerfectReal = isAudiophile && signalPath.bitPerfectActive;
  const resampledOrTranscoded =
    (isAudiophile && signalPath.resampled) || isTranscoded;

  let outLabel: string;
  if (playbackEngine === 'remote') {
    outLabel = t('Remote output');
  } else if (!isAudiophile) {
    outLabel = routeTag ? `Default (${routeTag})` : 'Default Player';
  } else {
    outLabel = shortOutputLabel(signalPath.outputMode, bitPerfectReal, routeTag);
  }

  const outSpecParts: string[] = [];
  if (outRate > 0 && !outLabel.includes('USB')) outSpecParts.push(fmtKhz(outRate));
  const usbSpec =
    isAudiophile && outLabel.includes('USB') && outRate > 0
      ? usbContainerFormat(t, outRate, srcBits, outBits, bitPerfectReal)
      : '';
  const outText = usbSpec
    ? `${outLabel}: ${usbSpec}`
    : outSpecParts.length > 0
      ? `${outLabel}: ${outSpecParts.join(' ')}`
      : outLabel;

  const dotColor = bitPerfectReal
    ? '#22C55E'
    : resampledOrTranscoded
      ? '#F59E0B'
      : '#9CA3AF';

  const statusTone = bitPerfectReal
    ? styles.barBitPerfect
    : resampledOrTranscoded
      ? styles.barWarning
      : undefined;

  return (
    <Pressable
      onPress={onPress}
      hitSlop={6}
      accessibilityRole="button"
      accessibilityLabel={t('Audio signal path')}
      style={({ pressed }) => [styles.container, statusTone, pressed && { opacity: 0.72 }]}
    >
      <View style={[styles.dot, { backgroundColor: dotColor }]} />
      <Text style={styles.text} numberOfLines={1} ellipsizeMode="tail">
        <Text style={[styles.outText, bitPerfectReal && styles.outBitPerfect, resampledOrTranscoded && styles.outWarning]}>
          {outText}
        </Text>
        <Text style={styles.sep}>{' · File: '}</Text>
        <Text style={styles.fileText}>{fileText}</Text>
      </Text>
      <Icon name="chevron-forward" size={14} color="#9CA3AF" />
    </Pressable>
  );
}

const styles = themed((colors) => ({
  container: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: 5,
    borderRadius: radius.pill,
    backgroundColor: 'rgba(255,255,255,0.08)',
    borderWidth: 0.5,
    borderColor: 'rgba(255,255,255,0.12)',
    alignSelf: 'flex-start',
    maxWidth: '100%',
    marginBottom: spacing.xs + 2,
  },
  barBitPerfect: {
    backgroundColor: 'rgba(34,197,94,0.14)',
    borderColor: 'rgba(34,197,94,0.35)',
  },
  barWarning: {
    backgroundColor: 'rgba(245,158,11,0.14)',
    borderColor: 'rgba(245,158,11,0.35)',
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  text: {
    flexShrink: 1,
    color: colors.textSecondary,
    fontSize: fontSize.xs,
    fontVariant: ['tabular-nums'],
  },
  outText: {
    color: colors.text,
    fontWeight: '600',
  },
  outBitPerfect: {
    color: '#4ADE80',
  },
  outWarning: {
    color: '#FBBF24',
  },
  sep: {
    color: colors.textMuted,
  },
  fileText: {
    color: colors.textSecondary,
    fontWeight: '400',
  },
}));
