/**
 * Compact live signal bar and bottom USB DAC status pill for the Now Playing screen.
 *
 * - `AudioSignalBar`: single centered Salt Player–style text line above the SeekBar
 *   (e.g. `USB Exclusive   FLAC 24-bit   48 kHz`); tapping opens `SignalPathSheet`.
 * - `PlayerDacStatusPill`: compact bottom pill showing live USB DAC name, volume mode,
 *   and dB level (`● FIIO QX13   HW VOL   0.0 dB` / `FIXED 100%` / `DIG VOL   -20.0 dB`);
 *   hidden when no USB DAC is connected. Tapping opens `/settings/usb-exclusive`.
 */
import { useIsFocused } from 'expo-router';
import { useEffect, useState } from 'react';
import { AppState, Pressable, Text, View } from 'react-native';

import { type Song } from '@/api/subsonic';
import Icon from '@/components/Icon';
import { useAudioRoute } from '@/hooks/useAudioRoute';
import { type TFunction, useT } from '@/i18n';
import { resolveTranscodeFormat, transcodeTarget } from '@/lib/audioQuality';
import { dbToVolumePercent, useAudiophile } from '@/store/audiophile';
import { useAuthStore } from '@/store/auth';
import { useNetworkType } from '@/store/networkType';
import { localSourceFor, usePlayerStore } from '@/store/player';
import { useSettings } from '@/store/settings';
import { fontSize, radius, spacing, themed, useTheme } from '@/theme';

function fmtKhz(hz: number): string {
  if (!hz || hz <= 0) return '';
  const khz = hz / 1000;
  return Number.isInteger(khz) ? `${khz} kHz` : `${khz.toFixed(1)} kHz`;
}

function routeShortTag(kind: string | undefined, t: TFunction): string {
  if (kind === 'bluetooth') return 'BT';
  if (kind === 'wired') return t('Wired');
  if (kind === 'car') return t('Car');
  return '';
}

function shortOutputLabel(mode: string, routeTag: string, t: TFunction): string {
  const upper = mode.toUpperCase();
  let base = t('Default');
  if (upper.includes('USB EXCLUSIVE')) base = 'USB Exclusive';
  else if (upper.includes('ANDROID 14+ BIT-PERFECT')) base = 'Android 14+ USB HAL';
  else if (upper.includes('DIRECT')) base = 'Direct';
  else if (upper.includes('AAUDIO')) base = 'AAudio';
  else if (upper.includes('OPENSL')) base = 'OpenSL ES';
  else if (upper.includes('AUDIOTRACK')) base = 'AudioTrack';
  else if (upper.includes('REMOTE')) base = 'Remote';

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
  useTheme();
  const t = useT();
  const isFocused = useIsFocused();
  const [appActive, setAppActive] = useState(AppState.currentState === 'active');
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
    const sub = AppState.addEventListener('change', (state) => {
      setAppActive(state === 'active');
    });
    return () => sub.remove();
  }, []);

  useEffect(() => {
    if (!isFocused || !appActive) return;
    refreshTelemetry();
    if (playbackEngine !== 'audiophile' || !isPlaying) return;
    const id = setInterval(refreshTelemetry, 1500);
    return () => clearInterval(id);
  }, [
    isFocused,
    appActive,
    song.id,
    playbackEngine,
    isPlaying,
    connectedDac?.vidPid,
    outputMode,
    refreshTelemetry,
  ]);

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

  const routeTag = routeShortTag(audioRoute?.kind, t);
  const outRate = isAudiophile && signalPath.outputSampleRate > 0
    ? signalPath.outputSampleRate
    : srcRate;
  const bitPerfectReal = isAudiophile && signalPath.bitPerfectActive;
  const resampledOrTranscoded =
    (isAudiophile && signalPath.resampled) || isTranscoded;

  let outLabel: string;
  if (playbackEngine === 'remote') {
    outLabel = t('Remote output');
  } else if (!isAudiophile) {
    outLabel = routeTag ? `${t('Default')} (${routeTag})` : t('Default Player');
  } else {
    outLabel = shortOutputLabel(signalPath.outputMode, routeTag, t);
  }

  const codecPart = srcBits > 0 ? `${srcCodec} ${srcBits}-bit` : srcCodec;
  const ratePart = outRate > 0 ? fmtKhz(outRate) : '';

  return (
    <Pressable
      onPress={onPress}
      hitSlop={8}
      accessibilityRole="button"
      accessibilityLabel={t('Audio signal path')}
      style={({ pressed }) => [styles.container, pressed && { opacity: 0.72 }]}
    >
      <Text style={styles.text} numberOfLines={1} ellipsizeMode="tail">
        <Text
          style={[
            styles.outText,
            bitPerfectReal && styles.outBitPerfect,
            resampledOrTranscoded && styles.outWarning,
          ]}
        >
          {outLabel}
        </Text>
        <Text style={styles.fileText}>{`   ${codecPart}`}</Text>
        {ratePart ? <Text style={styles.fileText}>{`   ${ratePart}`}</Text> : null}
      </Text>
    </Pressable>
  );
}

/**
 * Salt Player–style compact USB DAC & active volume status pill at the bottom
 * of the Now Playing screen. Hidden when no USB DAC is connected.
 */
export function PlayerDacStatusPill({ onPress }: { onPress: () => void }) {
  useTheme();
  const t = useT();
  const connectedDac = useAudiophile((s) => s.connectedDac);
  const signalPath = useAudiophile((s) => s.signalPath);
  const volumeControlMode = useAudiophile((s) => s.volumeControlMode);
  const hardwareVolumeDb = useAudiophile((s) => s.hardwareVolumeDb);
  const hwVolumeLocked = useAudiophile((s) => s.hwVolumeLocked);
  const lastError = useAudiophile((s) => s.lastError);

  if (connectedDac == null) return null;

  const dacName = (
    connectedDac.productName ||
    signalPath.outputDeviceName ||
    t('USB Audio DAC')
  ).toUpperCase();

  const resolvedMode =
    volumeControlMode === 'fixed_100'
      ? 'fixed_100'
      : signalPath.volumeMappingMode === 'digital' ||
          volumeControlMode === 'digital' ||
          (!signalPath.hasHardwareVolume && !connectedDac.hasVolumeControl)
        ? 'digital'
        : 'hardware_dac';

  const dbVal =
    resolvedMode === 'fixed_100'
      ? 0
      : resolvedMode === 'digital'
        ? (signalPath.digitalVolumeDb ?? hardwareVolumeDb)
        : hardwareVolumeDb;
  const pct = dbToVolumePercent(dbVal);
  const dbText =
    pct === 0 && resolvedMode !== 'fixed_100' ? t('Mute').toUpperCase() : `${dbVal.toFixed(1)} dB`;
  const summary =
    resolvedMode === 'fixed_100'
      ? `${dacName}   FIXED 100%`
      : `${dacName}   ${resolvedMode === 'digital' ? 'DIG VOL' : 'HW VOL'}   ${dbText}`;

  const hasErrorOrLock =
    hwVolumeLocked || lastError.trim().length > 0 || (signalPath.urbErrors ?? 0) > 0;
  const usbExclusiveActive =
    signalPath.outputMode.toUpperCase().includes('USB EXCLUSIVE') &&
    signalPath.formatNegotiationStatus === 'established';
  const statusColor = hasErrorOrLock
    ? '#EF4444'
    : usbExclusiveActive
      ? '#22C55E'
      : '#F59E0B';

  return (
    <Pressable
      onPress={onPress}
      hitSlop={6}
      accessibilityRole="button"
      accessibilityLabel={t('USB Exclusive Mode')}
      style={({ pressed }) => [
        styles.dacPill,
        hasErrorOrLock && styles.dacPillError,
        !hasErrorOrLock && !usbExclusiveActive && styles.dacPillStandby,
        pressed && { opacity: 0.72 },
      ]}
    >
      <View style={[styles.dot, { backgroundColor: statusColor }]} />
      {hwVolumeLocked ? (
        <Icon name="lock-closed-outline" size={11} color={statusColor} />
      ) : null}
      <Text
        style={[
          styles.dacPillText,
          hasErrorOrLock && styles.dacTextError,
          !hasErrorOrLock && !usbExclusiveActive && styles.dacTextStandby,
        ]}
        numberOfLines={1}
        ellipsizeMode="middle"
      >
        {summary}
      </Text>
    </Pressable>
  );
}

const styles = themed((colors) => {
  const isLight = colors.onInverse === '#FFFFFF';
  return {
    container: {
      alignSelf: 'center',
      maxWidth: '100%',
      paddingVertical: 2,
      paddingHorizontal: spacing.xs,
      marginBottom: spacing.xs + 2,
    },
    dot: {
      width: 6,
      height: 6,
      borderRadius: 3,
    },
    text: {
      textAlign: 'center',
      color: colors.textSecondary,
      fontSize: fontSize.xs,
      fontVariant: ['tabular-nums'],
    },
    outText: {
      color: colors.textSecondary,
      fontWeight: '600',
    },
    outBitPerfect: {
      color: isLight ? '#15803D' : '#4ADE80',
    },
    outWarning: {
      color: isLight ? '#B45309' : '#FBBF24',
    },
    fileText: {
      color: colors.textSecondary,
      fontWeight: '400',
    },
    dacPill: {
      flexDirection: 'row',
      alignItems: 'center',
      alignSelf: 'center',
      gap: 6,
      maxWidth: '100%',
      marginTop: spacing.sm + 2,
      paddingHorizontal: spacing.sm + 4,
      paddingVertical: 5,
      borderRadius: radius.pill,
      backgroundColor: isLight ? 'rgba(0,0,0,0.06)' : 'rgba(255,255,255,0.07)',
      borderWidth: 0.5,
      borderColor: isLight ? 'rgba(0,0,0,0.12)' : 'rgba(255,255,255,0.12)',
    },
    dacPillStandby: {
      backgroundColor: isLight ? 'rgba(245,158,11,0.12)' : 'rgba(245,158,11,0.14)',
      borderColor: isLight ? 'rgba(217,119,6,0.38)' : 'rgba(245,158,11,0.4)',
    },
    dacPillError: {
      backgroundColor: isLight ? 'rgba(239,68,68,0.1)' : 'rgba(239,68,68,0.14)',
      borderColor: isLight ? 'rgba(220,38,38,0.4)' : 'rgba(239,68,68,0.42)',
    },
    dacPillText: {
      flexShrink: 1,
      color: isLight ? colors.text : '#D1D5DB',
      fontSize: 11,
      fontWeight: '600',
      letterSpacing: 0.3,
      fontVariant: ['tabular-nums'],
    },
    dacTextStandby: {
      color: isLight ? '#B45309' : '#FBBF24',
    },
    dacTextError: {
      color: isLight ? '#B91C1C' : '#FCA5A5',
    },
  };
});
