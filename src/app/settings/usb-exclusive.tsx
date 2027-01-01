/**
 * Salt Player–inspired detailed USB Exclusive Mode screen with 12 card groups,
 * two-way synced with `audiophile-core` (Rust + Android `usbdevfs`).
 */
import Slider from '@react-native-community/slider';
import { useIsFocused, useRouter } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import {
  AppState,
  Pressable,
  ScrollView,
  Switch,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import Icon from '@/components/Icon';
import { useAudioRoute } from '@/hooks/useAudioRoute';
import { useT } from '@/i18n';
import {
  isDigitalVolumeBlockingBitPerfect,
  resolveActiveUsbVolumeMode,
  stepVolumeDb,
  volumePercentToDb,
} from '@/lib/audiophileVolume';
import { haptic } from '@/lib/haptics';
import {
  dbToVolumePercent,
  useAudiophile,
  type BatteryDiagnosticsInfo,
  type DigitalHeadroomDb,
  type LoudVolumeThresholdPct,
  type OutputBitDepthPref,
  type VolumeControlMode,
} from '@/store/audiophile';
import { useToast } from '@/store/toast';
import { colors, fontSize, radius, spacing, themed, useTheme } from '@/theme';

const SAMPLE_RATE_OPTIONS: { value: number; label: string }[] = [
  { value: 0, label: 'Adaptive' },
  { value: 44100, label: '44.1' },
  { value: 48000, label: '48' },
  { value: 88200, label: '88.2' },
  { value: 96000, label: '96' },
  { value: 176400, label: '176.4' },
  { value: 192000, label: '192' },
  { value: 352800, label: '352.8' },
  { value: 384000, label: '384' },
];

const BIT_DEPTH_OPTIONS: { value: OutputBitDepthPref; label: string }[] = [
  { value: 0, label: 'Adaptive' },
  { value: 16, label: '16-bit' },
  { value: 24, label: '24-bit' },
  { value: 32, label: '32-bit' },
];

const VOLUME_MODES: { value: VolumeControlMode; label: string }[] = [
  { value: 'auto', label: 'Auto' },
  { value: 'dac_hardware', label: 'DAC Hardware' },
  { value: 'digital', label: 'Digital' },
  { value: 'fixed_100', label: 'Fixed 100%' },
];

const LOUD_VOLUME_THRESHOLDS: LoudVolumeThresholdPct[] = [60, 70, 80, 90];

const HEADROOM_OPTIONS: DigitalHeadroomDb[] = [0, -1, -2, -3, -6];

const FG_BUFFER_STEPS = [50, 100, 150, 200, 250, 300, 400, 500];
const BG_BUFFER_STEPS = [500, 800, 1000, 1500, 2000, 2500, 3000];

function fmtRateKhz(hz: number): string {
  if (!hz || hz <= 0) return '—';
  const k = hz / 1000;
  return `${Number.isInteger(k) ? k : k.toFixed(1)} kHz`;
}

export default function UsbExclusiveScreen() {
  useTheme();
  const router = useRouter();
  const t = useT();
  const toast = useToast((s) => s.show);

  const outputMode = useAudiophile((s) => s.outputMode);
  const setOutputMode = useAudiophile((s) => s.setOutputMode);
  const detectedDacs = useAudiophile((s) => s.detectedDacs);
  const connectedDac = useAudiophile((s) => s.connectedDac);
  const detectDacs = useAudiophile((s) => s.detectDacs);
  const connectDac = useAudiophile((s) => s.connectDac);
  const disconnectDac = useAudiophile((s) => s.disconnectDac);
  const signalPath = useAudiophile((s) => s.signalPath);
  const diagnostics = useAudiophile((s) => s.diagnostics);
  const bitPerfect = useAudiophile((s) => s.bitPerfect);
  const setBitPerfect = useAudiophile((s) => s.setBitPerfect);
  const targetSampleRate = useAudiophile((s) => s.targetSampleRate);
  const setTargetSampleRate = useAudiophile((s) => s.setTargetSampleRate);
  const outputBitDepthPref = useAudiophile((s) => s.outputBitDepthPref);
  const setOutputBitDepthPref = useAudiophile((s) => s.setOutputBitDepthPref);
  const hardwareVolumeDb = useAudiophile((s) => s.hardwareVolumeDb);
  const sliderResetSeq = useAudiophile((s) => s.sliderResetSeq);
  const hwVolumeLocked = useAudiophile((s) => s.hwVolumeLocked);
  const requestSliderVolumeDb = useAudiophile((s) => s.requestSliderVolumeDb);
  const confirmLoudVolume = useAudiophile((s) => s.confirmLoudVolume);
  const setConfirmLoudVolume = useAudiophile((s) => s.setConfirmLoudVolume);
  const loudVolumeThresholdPct = useAudiophile((s) => s.loudVolumeThresholdPct);
  const setLoudVolumeThresholdPct = useAudiophile((s) => s.setLoudVolumeThresholdPct);
  const volumeControlMode = useAudiophile((s) => s.volumeControlMode);
  const setVolumeControlMode = useAudiophile((s) => s.setVolumeControlMode);
  const smoothVolumeHandoff = useAudiophile((s) => s.smoothVolumeHandoff);
  const setSmoothVolumeHandoff = useAudiophile((s) => s.setSmoothVolumeHandoff);
  const safeVolumeOnNewDac = useAudiophile((s) => s.safeVolumeOnNewDac);
  const setSafeVolumeOnNewDac = useAudiophile((s) => s.setSafeVolumeOnNewDac);
  const safeVolumeDb = useAudiophile((s) => s.safeVolumeDb);
  const digitalHeadroomDb = useAudiophile((s) => s.digitalHeadroomDb);
  const setDigitalHeadroomDb = useAudiophile((s) => s.setDigitalHeadroomDb);
  const tpdfDitherEnabled = useAudiophile((s) => s.tpdfDitherEnabled);
  const setTpdfDitherEnabled = useAudiophile((s) => s.setTpdfDitherEnabled);
  const fgBufferMs = useAudiophile((s) => s.fgBufferMs);
  const setFgBufferMs = useAudiophile((s) => s.setFgBufferMs);
  const bgBufferMs = useAudiophile((s) => s.bgBufferMs);
  const setBgBufferMs = useAudiophile((s) => s.setBgBufferMs);
  const bitDepthCompat = useAudiophile((s) => s.bitDepthCompat);
  const setBitDepthCompat = useAudiophile((s) => s.setBitDepthCompat);
  const channelCompat = useAudiophile((s) => s.channelCompat);
  const setChannelCompat = useAudiophile((s) => s.setChannelCompat);
  const delayedUsbLink = useAudiophile((s) => s.delayedUsbLink);
  const setDelayedUsbLink = useAudiophile((s) => s.setDelayedUsbLink);
  const usbPromptWhenClosed = useAudiophile((s) => s.usbPromptWhenClosed);
  const setUsbPromptWhenClosed = useAudiophile((s) => s.setUsbPromptWhenClosed);
  const askUsbVolumeOnConnect = useAudiophile((s) => s.askUsbVolumeOnConnect);
  const setAskUsbVolumeOnConnect = useAudiophile((s) => s.setAskUsbVolumeOnConnect);
  const oneUiKeepAliveEnabled = useAudiophile((s) => s.oneUiKeepAliveEnabled);
  const setOneUiKeepAliveEnabled = useAudiophile((s) => s.setOneUiKeepAliveEnabled);
  const testToneEnabled = useAudiophile((s) => s.testToneEnabled);
  const toggleTestTone = useAudiophile((s) => s.toggleTestTone);
  const resetSignalStats = useAudiophile((s) => s.resetSignalStats);
  const refreshTelemetry = useAudiophile((s) => s.refreshTelemetry);
  const copyDiagnosticsLog = useAudiophile((s) => s.copyDiagnosticsLog);
  const getBatteryDiagnostics = useAudiophile((s) => s.getBatteryDiagnostics);
  const openBatteryOptimizationSettings = useAudiophile((s) => s.openBatteryOptimizationSettings);

  const isFocused = useIsFocused();
  const [appActive, setAppActive] = useState(() => AppState.currentState === 'active');
  const [battery, setBattery] = useState<BatteryDiagnosticsInfo>(() => getBatteryDiagnostics());
  const [draggingPct, setDraggingPct] = useState<number | null>(null);
  const audioRoute = useAudioRoute();

  const refreshAll = useCallback(() => {
    detectDacs();
    refreshTelemetry();
    setBattery(getBatteryDiagnostics());
  }, [detectDacs, refreshTelemetry, getBatteryDiagnostics]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      setAppActive(state === 'active');
    });
    return () => sub.remove();
  }, []);

  useEffect(() => {
    if (!isFocused || !appActive) return;
    refreshAll();
    const timer = setInterval(() => {
      refreshTelemetry();
      setBattery(getBatteryDiagnostics());
    }, 1000);
    return () => clearInterval(timer);
  }, [isFocused, appActive, refreshAll, refreshTelemetry, getBatteryDiagnostics]);

  const masterEnabled = outputMode === 'usb_exclusive';
  const usbModeAllowed = outputMode === 'usb_exclusive' || outputMode === 'auto';
  const isPassiveAnalogAdapter =
    outputMode === 'usb_exclusive' &&
    connectedDac == null &&
    detectedDacs.length === 0 &&
    audioRoute?.kind === 'wired';
  const resolvedVolumeMode = resolveActiveUsbVolumeMode(
    volumeControlMode,
    signalPath,
    connectedDac,
  );
  const fixedVolume = resolvedVolumeMode === 'fixed_100';
  const hasHwVol = Boolean(signalPath.hasHardwareVolume || connectedDac?.hasVolumeControl);
  const effectiveVolDb = fixedVolume ? 0 : hardwareVolumeDb;
  const digitalVolBreaksBp = isDigitalVolumeBlockingBitPerfect({
    bitPerfect,
    connectedDac,
    volumeControlMode,
    hasHardwareVolume: signalPath.hasHardwareVolume,
    hardwareVolumeDb,
    digitalVolumeDb: signalPath.digitalVolumeDb,
    isPlaying: signalPath.isPlaying,
    bitPerfectBlockers: signalPath.bitPerfectBlockers,
  });
  const usbRouted =
    connectedDac != null && signalPath.outputMode.toUpperCase().includes('USB EXCLUSIVE');
  const showWarning = signalPath.isPlaying && !usbRouted;
  const waterlineMs = signalPath.bufferWaterlineMs ?? 0;
  const waterlineRatio = fgBufferMs > 0 ? Math.max(0, Math.min(1, waterlineMs / fgBufferMs)) : 0;
  const minWaterlineMs = Math.max(20, Math.round(fgBufferMs * 0.25));
  const minWaterlineRatio = fgBufferMs > 0 ? Math.min(1, minWaterlineMs / fgBufferMs) : 0.25;
  const urbErrors = signalPath.urbErrors ?? diagnostics.urbErrors ?? 0;
  const underruns = signalPath.underruns ?? diagnostics.underruns ?? 0;
  const transferStable = urbErrors === 0 && underruns === 0;
  const isoTotal = signalPath.isoTotalUrbs > 0 ? signalPath.isoTotalUrbs : 8;
  const readbackDb =
    typeof signalPath.hardwareVolumeReadbackDb === 'number'
      ? signalPath.hardwareVolumeReadbackDb
      : null;
  const actualVolPct = dbToVolumePercent(effectiveVolDb);
  const shownVolPct = draggingPct ?? actualVolPct;
  const shownVolDb = draggingPct !== null ? volumePercentToDb(draggingPct) : effectiveVolDb;
  const peakText =
    signalPath.samplePeakDb <= -119 ? '-∞ dBFS' : `${signalPath.samplePeakDb.toFixed(1)} dBFS`;
  const uacLabel =
    connectedDac?.uacVersion || signalPath.uacVersion || diagnostics.uacVersion || '—';
  const vidPid = connectedDac?.vidPid || signalPath.usbVidPid || '—';

  const handleToggleMaster = (next: boolean) => {
    haptic('light');
    setOutputMode(next ? 'usb_exclusive' : 'auto');
  };

  return (
    <SafeAreaView style={styles.safe} edges={['top', 'bottom']}>
      {/* 1. Top Bar */}
      <View style={styles.topBar}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('Back')}
          onPress={() => router.back()}
          style={styles.circleBtn}
        >
          <Icon name="chevron-back" size={22} color={colors.text} />
        </Pressable>
        <Text style={styles.topTitle} numberOfLines={1}>
          {t('USB Exclusive Mode')}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('Refresh')}
          onPress={() => {
            haptic('light');
            refreshAll();
          }}
          style={styles.circleBtn}
        >
          <Icon name="refresh" size={20} color={colors.text} />
        </Pressable>
      </View>

      <ScrollView contentContainerStyle={styles.scroll} showsVerticalScrollIndicator={false}>
        {/* 2. Hero Status Card */}
        <View style={[styles.card, connectedDac && styles.heroCardConnected]}>
          <View style={styles.rowBetween}>
            <Text style={styles.kicker}>USB EXCLUSIVE</Text>
            <View style={[styles.statusPill, connectedDac ? styles.pillGreen : styles.pillAmber]}>
              <View style={[styles.dot, connectedDac ? styles.dotGreen : styles.dotAmber]} />
              <Text style={[styles.pillText, connectedDac ? styles.textGreen : styles.textAmber]}>
                {connectedDac
                  ? usbRouted && signalPath.isPlaying
                    ? t('Running')
                    : t('Connected')
                  : t('Waiting for connection::usb')}
              </Text>
            </View>
          </View>

          <Text style={styles.heroDevice} numberOfLines={2}>
            {connectedDac ? connectedDac.productName : t('No USB device recognized')}
          </Text>

          <View style={styles.linkRow}>
            <Text style={styles.linkLabel}>{t('Output link')}</Text>
            <Text style={[styles.linkValue, usbRouted && styles.textGreen]}>
              {usbRouted
                ? `${t('Active')} (${uacLabel})`
                : connectedDac
                  ? t('Standby')
                  : t('Not routed')}
            </Text>
          </View>

          <View style={styles.statsGrid}>
            <View style={styles.statCell}>
              <Text style={styles.statLabel}>{t('Format')}</Text>
              <Text style={styles.statValue}>{fmtRateKhz(signalPath.outputSampleRate)}</Text>
            </View>
            <View style={styles.statCell}>
              <Text style={styles.statLabel}>{t('Depth')}</Text>
              <Text style={styles.statValue}>
                {signalPath.outputBitDepth > 0 ? `${signalPath.outputBitDepth}-bit` : '—'}
              </Text>
            </View>
            <View style={styles.statCell}>
              <Text style={styles.statLabel}>{t('USB ID')}</Text>
              <Text style={styles.statValue} numberOfLines={1}>
                {vidPid}
              </Text>
            </View>
          </View>

          {detectedDacs.length > 0 ? (
            <Pressable
              style={[styles.primaryBtn, connectedDac && styles.secondaryBtn]}
              onPress={() => {
                haptic('light');
                if (connectedDac) {
                  void disconnectDac();
                } else {
                  void connectDac(detectedDacs[0].vidPid);
                }
              }}
            >
              <Icon
                name={connectedDac ? 'close-circle-outline' : 'hardware-chip-outline'}
                size={18}
                color={connectedDac ? colors.text : colors.onAccent}
              />
              <Text style={[styles.primaryBtnText, connectedDac && { color: colors.text }]}>
                {connectedDac ? t('Disconnect USB DAC') : t('Connect USB DAC')}
              </Text>
            </Pressable>
          ) : null}
        </View>

        {/* 3. Transfer Status Card */}
        <View style={styles.card}>
          <View style={styles.rowBetween}>
            <Text style={styles.cardTitle}>{t('Transfer status')}</Text>
            <View
              style={[
                styles.statusPill,
                !transferStable
                  ? styles.pillAmber
                  : signalPath.isPlaying
                    ? styles.pillGreen
                    : styles.pillNeutral,
              ]}
            >
              <Text
                style={[
                  styles.pillText,
                  !transferStable
                    ? styles.textAmber
                    : signalPath.isPlaying
                      ? styles.textGreen
                      : undefined,
                ]}
              >
                {!transferStable
                  ? t('Degraded')
                  : signalPath.isPlaying
                    ? t('Stable')
                    : t('Idle')}
              </Text>
            </View>
          </View>
          <View style={styles.transferRow}>
            <View>
              <Text style={styles.bigMetric}>{waterlineMs} ms</Text>
              <Text style={styles.subtle}>{t('Buffer waterline')}</Text>
            </View>
            <View style={styles.isoBadge}>
              <Text style={styles.isoText}>
                ISO {signalPath.isoInFlight}/{isoTotal}
              </Text>
              <Text style={styles.subtle}>
                FB {signalPath.feedbackHz > 0 ? `${signalPath.feedbackHz.toFixed(1)} Hz` : '—'} · ERR {urbErrors}
              </Text>
            </View>
          </View>
          <View style={styles.progressTrack}>
            <View style={[styles.progressFill, { width: `${Math.round(waterlineRatio * 100)}%` }]} />
            <View
              style={[
                styles.minMarker,
                { left: `${Math.round(minWaterlineRatio * 100)}%` },
              ]}
            />
          </View>
          <View style={styles.rowBetween}>
            <Text style={styles.subtle}>{`${t('Min')} ${minWaterlineMs} ms`}</Text>
            <Text style={styles.subtle}>{`${t('Target')} ${fgBufferMs} ms`}</Text>
          </View>
        </View>

        {/* 4. Master Switch & Warning */}
        <View style={styles.card}>
          <View style={styles.rowBetween}>
            <View style={styles.flex1}>
              <Text style={styles.cardTitle}>{t('USB Exclusive Mode')}</Text>
              <Text style={styles.subtle}>
                {t('Direct UAC1/UAC2 usbdevfs routing bypassing the Android mixer.')}
              </Text>
            </View>
            <Switch
              value={masterEnabled}
              onValueChange={handleToggleMaster}
              trackColor={{ false: colors.control, true: colors.accent }}
              thumbColor={colors.knob}
            />
          </View>
          {isPassiveAnalogAdapter ? (
            <View style={styles.warningBanner}>
              <Icon name="warning-outline" size={18} color="#F59E0B" />
              <Text style={styles.warningText}>
                {t('Passive analog adapter detected (no USB Audio DAC chip). Falling back to Android audio output because USB Exclusive requires a USB Audio DAC.')}
              </Text>
            </View>
          ) : showWarning ? (
            <View style={styles.warningBanner}>
              <Icon name="warning-outline" size={18} color="#F59E0B" />
              <Text style={styles.warningText}>
                {t('Audio is currently playing without USB Exclusive routing. Connect a USB DAC to engage direct output.')}
              </Text>
            </View>
          ) : null}
        </View>

        {/* 5. Output Format */}
        <View style={styles.card}>
          <Text style={styles.cardTitle}>{t('Output format')}</Text>
          <Text style={styles.fieldLabel}>{t('Output sample rate')}</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
            {SAMPLE_RATE_OPTIONS.map((opt) => {
              const active = targetSampleRate === opt.value;
              return (
                <Pressable
                  key={opt.value}
                  disabled={bitPerfect}
                  onPress={() => setTargetSampleRate(opt.value)}
                  style={[styles.chip, active && styles.chipActive, bitPerfect && { opacity: 0.45 }]}
                >
                  <Text style={[styles.chipText, active && styles.chipTextActive]}>
                    {opt.value === 0 ? t('Adaptive') : `${opt.label} kHz`}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>

          <Text style={[styles.fieldLabel, { marginTop: spacing.md }]}>{t('Output bit depth')}</Text>
          <View style={styles.wrapRow}>
            {BIT_DEPTH_OPTIONS.map((opt) => {
              const active = outputBitDepthPref === opt.value;
              return (
                <Pressable
                  key={opt.value}
                  disabled={bitPerfect}
                  onPress={() => setOutputBitDepthPref(opt.value)}
                  style={[styles.chip, active && styles.chipActive, bitPerfect && { opacity: 0.45 }]}
                >
                  <Text style={[styles.chipText, active && styles.chipTextActive]}>
                    {opt.value === 0 ? t('Adaptive') : opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          {bitPerfect ? (
            <Text style={styles.subtle}>{t('Locked while Bit-Perfect mode is on')}</Text>
          ) : null}
        </View>

        {/* 6. Signal Path */}
        <View style={styles.card}>
          <Text style={styles.cardTitle}>{t('Signal path')}</Text>
          <View style={styles.kvList}>
            <View style={styles.kvRow}>
              <Text style={styles.kvKey}>{t('Source file')}</Text>
              <Text style={styles.kvVal}>
                {signalPath.sourceCodec} · {fmtRateKhz(signalPath.sourceSampleRate)}{' '}
                {signalPath.sourceBitDepth > 0 ? `${signalPath.sourceBitDepth}-bit` : ''}
              </Text>
            </View>
            <View style={styles.kvRow}>
              <Text style={styles.kvKey}>{t('Playback stream')}</Text>
              <Text style={[styles.kvVal, signalPath.bitPerfectActive && styles.textGreen]}>
                {signalPath.dspStatus}
              </Text>
            </View>
            <View style={styles.kvRow}>
              <Text style={styles.kvKey}>{t('Decoding precision')}</Text>
              <Text
                style={[
                  styles.kvVal,
                  (signalPath.decodingPrecision === 'Integer PCM' ||
                    signalPath.decodingPrecision === '1-bit DSD') &&
                    styles.textGreen,
                ]}
              >
                {signalPath.decodingPrecision === 'Integer PCM'
                  ? t('Integer PCM')
                  : signalPath.decodingPrecision === '1-bit DSD'
                    ? t('1-bit DSD')
                    : t('64-bit Float')}
              </Text>
            </View>
            <View style={styles.kvRow}>
              <Text style={styles.kvKey}>{t('System mixer')}</Text>
              <Text style={[styles.kvVal, signalPath.systemMixerBypassed && styles.textGreen]}>
                {signalPath.systemMixerBypassed ? t('Bypassed') : t('Android mixer')}
              </Text>
            </View>
            <View style={styles.kvRow}>
              <Text style={styles.kvKey}>{t('DAC endpoint')}</Text>
              <Text style={styles.kvVal}>
                {signalPath.outputDeviceName} · {fmtRateKhz(signalPath.outputSampleRate)}
              </Text>
            </View>
          </View>
          <Text style={styles.footnote}>
            {signalPath.decodingPrecision === 'Integer PCM' && signalPath.bitPerfectActive
              ? t('Pure Integer PCM bypass active · 0 DSP processing.')
              : t('64-bit float internal pipeline · 100% bypassed when Bit-Perfect is active.')}
          </Text>
        </View>

        {/* 7. Volume */}
        <View style={styles.card}>
          <View style={styles.rowBetween}>
            <Text style={styles.cardTitle}>{t('Volume')}</Text>
            <Text style={styles.metricInline}>
              {shownVolPct}% · {shownVolPct === 0 ? t('Mute') : `${shownVolDb.toFixed(1)} dB`}
            </Text>
          </View>
          <View style={styles.volSliderWrap}>
            {draggingPct !== null ? (
              <View style={styles.floatingDbWrap} pointerEvents="none">
                <View style={styles.floatingDbBadge}>
                  <Text style={styles.floatingDbText}>
                    {shownVolPct}% · {shownVolPct === 0 ? t('Mute') : `${shownVolDb.toFixed(1)} dB`}
                  </Text>
                </View>
              </View>
            ) : null}
            <View style={[styles.stepperRow, fixedVolume && { opacity: 0.5 }]}>
              <Pressable
                style={styles.stepBtn}
                disabled={fixedVolume}
                onPress={() => requestSliderVolumeDb(stepVolumeDb(hardwareVolumeDb, -1, 2))}
              >
                <Icon name="remove" size={18} color={colors.text} />
              </Pressable>
              <Slider
                key={sliderResetSeq}
                style={styles.volSlider}
                minimumValue={0}
                maximumValue={100}
                step={1}
                value={actualVolPct}
                disabled={fixedVolume}
                minimumTrackTintColor={hwVolumeLocked ? '#F59E0B' : colors.accent}
                maximumTrackTintColor={colors.surfaceHighlight}
                thumbTintColor={colors.text}
                onValueChange={(v) => setDraggingPct(Math.round(v))}
                onSlidingComplete={(v) => {
                  const rounded = Math.round(v);
                  setDraggingPct(null);
                  requestSliderVolumeDb(volumePercentToDb(rounded));
                }}
              />
              <Pressable
                style={styles.stepBtn}
                disabled={fixedVolume}
                onPress={() => requestSliderVolumeDb(stepVolumeDb(hardwareVolumeDb, 1, 2))}
              >
                <Icon name="add" size={18} color={colors.text} />
              </Pressable>
            </View>
          </View>
          {fixedVolume ? (
            <Text style={styles.subtle}>{t('Locked at 0.0 dB (Fixed 100%)')}</Text>
          ) : null}

          <Text style={[styles.fieldLabel, { marginTop: spacing.md }]}>{t('Volume control')}</Text>
          <View style={styles.wrapRow}>
            {VOLUME_MODES.map((m) => {
              const active = volumeControlMode === m.value;
              return (
                <Pressable
                  key={m.value}
                  onPress={() => setVolumeControlMode(m.value)}
                  style={[styles.chip, active && styles.chipActive]}
                >
                  <Text style={[styles.chipText, active && styles.chipTextActive]}>
                    {m.value === 'auto'
                      ? t('Auto')
                      : m.value === 'dac_hardware'
                        ? t('DAC Hardware')
                        : m.value === 'digital'
                          ? t('Digital')
                          : t('Fixed 100%')}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <Text
            style={[
              styles.readbackLine,
              hwVolumeLocked
                ? styles.textAmber
                : hasHwVol
                  ? styles.textGreen
                  : undefined,
            ]}
          >
            {hasHwVol
              ? hwVolumeLocked
                ? `${t('DAC hardware volume')} · ${t('Locked at 0.0 dB')}`
                : readbackDb !== null
                  ? `${t('DAC hardware volume')} · ${t('Readback')} ${readbackDb.toFixed(1)} dB`
                  : `${t('DAC hardware volume')} · ${t('Supported')}`
              : `${t('DAC hardware volume')} · ${t('Unsupported (Digital fallback)')}`}
          </Text>

          {hwVolumeLocked ? (
            <View style={styles.warningBanner}>
              <Icon name="lock-closed-outline" size={18} color="#F59E0B" />
              <Text style={styles.warningText}>
                {t('DAC locked UAC volume at 0.0 dB')}
              </Text>
            </View>
          ) : null}

          {digitalVolBreaksBp ? (
            <View style={styles.warningBanner}>
              <Icon name="warning-outline" size={18} color="#F59E0B" />
              <Text style={styles.warningText}>
                {t('Digital volume attenuation temporarily disables Bit-Perfect mode. Switch to DAC Hardware or Fixed 100% for pure bit-perfect output.')}
              </Text>
            </View>
          ) : null}

          <View style={[styles.toggleRow, { marginTop: spacing.sm }]}>
            <View style={styles.flex1}>
              <Text style={styles.rowLabel}>{t('Confirm loud volume')}</Text>
              <Text style={styles.subtle}>
                {confirmLoudVolume
                  ? t('Warn before dragging slider above {pct}%', { pct: loudVolumeThresholdPct })
                  : t('Apply slider volume changes immediately')}
              </Text>
            </View>
            <Switch
              value={confirmLoudVolume}
              onValueChange={(on) => {
                haptic('light');
                setConfirmLoudVolume(on);
              }}
              trackColor={{ false: colors.control, true: colors.accent }}
              thumbColor={colors.knob}
            />
          </View>
          <View style={[styles.wrapRow, !confirmLoudVolume && { opacity: 0.45 }]}>
            {LOUD_VOLUME_THRESHOLDS.map((pct) => {
              const active = loudVolumeThresholdPct === pct;
              return (
                <Pressable
                  key={pct}
                  disabled={!confirmLoudVolume}
                  onPress={() => {
                    haptic('light');
                    setLoudVolumeThresholdPct(pct);
                  }}
                  style={[styles.chip, active && styles.chipActive]}
                >
                  <Text style={[styles.chipText, active && styles.chipTextActive]}>{`${pct}%`}</Text>
                </Pressable>
              );
            })}
          </View>

          <View style={[styles.toggleRow, { marginTop: spacing.sm }]}>
            <View style={styles.flex1}>
              <Text style={styles.rowLabel}>{t('Safe volume on new DAC')}</Text>
              <Text style={styles.subtle}>
                {safeVolumeOnNewDac
                  ? `${t('Safe start')}: ${safeVolumeDb.toFixed(0)} dB`
                  : t('Restores last saved volume per DAC')}
              </Text>
            </View>
            <Switch
              value={safeVolumeOnNewDac}
              onValueChange={(on) => {
                setSafeVolumeOnNewDac(on);
              }}
              trackColor={{ false: colors.control, true: colors.accent }}
              thumbColor={colors.knob}
            />
          </View>

          <View style={styles.toggleRow}>
            <View style={styles.flex1}>
              <Text style={styles.rowLabel}>{t('Smooth volume handoff')}</Text>
              <Text style={styles.subtle}>
                {t('Briefly mutes DAC during stream start and sample-rate changes to prevent pops')}
              </Text>
            </View>
            <Switch
              value={smoothVolumeHandoff}
              onValueChange={setSmoothVolumeHandoff}
              trackColor={{ false: colors.control, true: colors.accent }}
              thumbColor={colors.knob}
            />
          </View>
        </View>

        {/* 8. Digital Processing */}
        <View style={styles.card}>
          <Text style={styles.cardTitle}>{t('Digital processing')}</Text>
          <View style={styles.toggleRow}>
            <View style={styles.flex1}>
              <Text style={styles.rowLabel}>{t('Bit-Perfect mode')}</Text>
              <Text style={styles.subtle}>
                {t('Bypass headroom, dither, EQ, and resampling')}
              </Text>
            </View>
            <Switch
              value={bitPerfect}
              onValueChange={setBitPerfect}
              trackColor={{ false: colors.control, true: colors.accent }}
              thumbColor={colors.knob}
            />
          </View>

          <Text style={[styles.fieldLabel, { marginTop: spacing.md }]}>{t('Digital headroom')}</Text>
          <View style={styles.wrapRow}>
            {HEADROOM_OPTIONS.map((db) => {
              const active = digitalHeadroomDb === db;
              return (
                <Pressable
                  key={db}
                  disabled={bitPerfect}
                  onPress={() => setDigitalHeadroomDb(db)}
                  style={[styles.chip, active && styles.chipActive, bitPerfect && { opacity: 0.45 }]}
                >
                  <Text style={[styles.chipText, active && styles.chipTextActive]}>{db} dB</Text>
                </Pressable>
              );
            })}
          </View>
          {bitPerfect ? (
            <Text style={styles.subtle}>{t('Locked while Bit-Perfect mode is on')}</Text>
          ) : null}

          <View style={[styles.toggleRow, bitPerfect && { opacity: 0.5 }]}>
            <View style={styles.flex1}>
              <Text style={styles.rowLabel}>{t('TPDF dither')}</Text>
              <Text style={styles.subtle}>
                {bitPerfect
                  ? t('Locked while Bit-Perfect mode is on')
                  : t('Triangular PDF dither when outputting 16-bit PCM')}
              </Text>
            </View>
            <Switch
              value={tpdfDitherEnabled}
              disabled={bitPerfect}
              onValueChange={setTpdfDitherEnabled}
              trackColor={{ false: colors.control, true: colors.accent }}
              thumbColor={colors.knob}
            />
          </View>

          <Pressable
            style={styles.navLinkRow}
            onPress={() => router.push('/settings/audio-engine')}
          >
            <Text style={styles.navLinkText}>
              {t('PEQ, AutoEQ, Crossfeed, Convolver & Balance')}
            </Text>
            <Icon name="chevron-forward" size={18} color={colors.textSecondary} />
          </Pressable>
        </View>

        {/* 9. Transfer Buffer */}
        <View style={styles.card}>
          <Text style={styles.cardTitle}>{t('Transfer buffer')}</Text>
          <View style={styles.kvRow}>
            <Text style={styles.kvKey}>{t('Foreground buffer')}</Text>
            <Text style={styles.metricInline}>{fgBufferMs} ms</Text>
          </View>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
            {FG_BUFFER_STEPS.map((ms) => {
              const active = fgBufferMs === ms;
              return (
                <Pressable
                  key={ms}
                  onPress={() => setFgBufferMs(ms)}
                  style={[styles.chip, active && styles.chipActive]}
                >
                  <Text style={[styles.chipText, active && styles.chipTextActive]}>{ms} ms</Text>
                </Pressable>
              );
            })}
          </ScrollView>

          <View style={[styles.kvRow, { marginTop: spacing.md }]}>
            <Text style={styles.kvKey}>{t('Background buffer')}</Text>
            <Text style={styles.metricInline}>{bgBufferMs} ms</Text>
          </View>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
            {BG_BUFFER_STEPS.map((ms) => {
              const active = bgBufferMs === ms;
              return (
                <Pressable
                  key={ms}
                  onPress={() => setBgBufferMs(ms)}
                  style={[styles.chip, active && styles.chipActive]}
                >
                  <Text style={[styles.chipText, active && styles.chipTextActive]}>{ms} ms</Text>
                </Pressable>
              );
            })}
          </ScrollView>
        </View>

        {/* 10. Compatibility */}
        <View style={styles.card}>
          <Text style={styles.cardTitle}>{t('Compatibility')}</Text>
          <View style={styles.toggleRow}>
            <View style={styles.flex1}>
              <Text style={styles.rowLabel}>{t('Bit depth compatibility')}</Text>
              <Text style={styles.subtle}>
                {t('Converts or zero-pads bit depth to a format your DAC accepts when native 24-bit is rejected')}
              </Text>
            </View>
            <Switch
              value={bitDepthCompat}
              onValueChange={setBitDepthCompat}
              trackColor={{ false: colors.control, true: colors.accent }}
              thumbColor={colors.knob}
            />
          </View>
          <View style={styles.toggleRow}>
            <View style={styles.flex1}>
              <Text style={styles.rowLabel}>{t('Channel compatibility')}</Text>
              <Text style={styles.subtle}>
                {t('Converts mono or multi-channel sources to 2-channel stereo for stereo USB DACs')}
              </Text>
            </View>
            <Switch
              value={channelCompat}
              onValueChange={setChannelCompat}
              trackColor={{ false: colors.control, true: colors.accent }}
              thumbColor={colors.knob}
            />
          </View>
          <View style={styles.toggleRow}>
            <View style={styles.flex1}>
              <Text style={styles.rowLabel}>{t('Delayed USB output link')}</Text>
              <Text style={styles.subtle}>
                {t("Adds a brief delay when opening the USB stream so slow-waking DACs don't clip the first second")}
              </Text>
            </View>
            <Switch
              value={delayedUsbLink}
              onValueChange={setDelayedUsbLink}
              trackColor={{ false: colors.control, true: colors.accent }}
              thumbColor={colors.knob}
            />
          </View>
          <View style={styles.toggleRow}>
            <View style={styles.flex1}>
              <Text style={styles.rowLabel}>
                {t('USB prompt when Resonus Extended is closed')}
              </Text>
              <Text style={styles.subtle}>
                {t('Shows the USB permission prompt when plugging in a DAC while the app is closed (turn off if you use the DAC with other apps)')}
              </Text>
            </View>
            <Switch
              value={usbPromptWhenClosed}
              onValueChange={setUsbPromptWhenClosed}
              trackColor={{ false: colors.control, true: colors.accent }}
              thumbColor={colors.knob}
            />
          </View>
          <View style={[styles.toggleRow, !usbModeAllowed && { opacity: 0.5 }]}>
            <View style={styles.flex1}>
              <Text style={styles.rowLabel}>
                {t('Ask volume mode on USB DAC connect')}
              </Text>
              {!usbModeAllowed ? (
                <Text style={styles.subtle}>
                  {t('Only applies to USB Exclusive / Auto')}
                </Text>
              ) : null}
            </View>
            <Switch
              value={askUsbVolumeOnConnect}
              disabled={!usbModeAllowed}
              onValueChange={setAskUsbVolumeOnConnect}
              trackColor={{ false: colors.control, true: colors.accent }}
              thumbColor={colors.knob}
            />
          </View>
          <View style={styles.toggleRow}>
            <View style={styles.flex1}>
              <Text style={styles.rowLabel}>{t('One UI background keep-alive')}</Text>
              <Text style={styles.subtle}>
                {t('Silent audio anchor + Android 14+ ADPF hint to prevent background stutter on Samsung One UI')}
              </Text>
            </View>
            <Switch
              value={oneUiKeepAliveEnabled}
              onValueChange={setOneUiKeepAliveEnabled}
              trackColor={{ false: colors.control, true: colors.accent }}
              thumbColor={colors.knob}
            />
          </View>
        </View>

        {/* 11. Signal Monitor */}
        <View style={styles.card}>
          <View style={styles.rowBetween}>
            <Text style={styles.cardTitle}>{t('Signal monitor')}</Text>
            <Pressable
              style={styles.smallBtn}
              onPress={() => {
                resetSignalStats();
                toast(t('Signal statistics reset'));
              }}
            >
              <Text style={styles.smallBtnText}>{t('Reset statistics')}</Text>
            </Pressable>
          </View>
          <View style={styles.statsGrid}>
            <View style={styles.statCell}>
              <Text style={styles.statLabel}>{t('Peak hold')}</Text>
              <Text style={styles.statValue}>{peakText}</Text>
            </View>
            <View style={styles.statCell}>
              <Text style={styles.statLabel}>{t('Clipped')}</Text>
              <Text style={[styles.statValue, signalPath.clippedSamples > 0 && { color: colors.danger }]}>
                {signalPath.clippedSamples}
              </Text>
            </View>
            <View style={styles.statCell}>
              <Text style={styles.statLabel}>{t('Invalid')}</Text>
              <Text style={[styles.statValue, signalPath.invalidSamples > 0 && { color: colors.danger }]}>
                {signalPath.invalidSamples}
              </Text>
            </View>
          </View>
        </View>

        {/* 12. Support */}
        <View style={styles.card}>
          <Text style={styles.cardTitle}>{t('Background playback diagnostics')}</Text>
          <View style={styles.kvList}>
            <View style={styles.kvRow}>
              <Text style={styles.kvKey}>{t('Battery optimization')}</Text>
              <Text style={[styles.kvVal, battery.batteryUnrestricted ? styles.textGreen : styles.textAmber]}>
                {battery.batteryUnrestricted ? t('Unrestricted') : t('Restricted')}
              </Text>
            </View>
            <View style={styles.kvRow}>
              <Text style={styles.kvKey}>{t('Foreground service')}</Text>
              <Text style={[styles.kvVal, battery.foregroundServiceActive && styles.textGreen]}>
                {battery.foregroundServiceActive ? t('Active') : t('Idle')}
              </Text>
            </View>
            <View style={styles.kvRow}>
              <Text style={styles.kvKey}>WakeLock</Text>
              <Text style={[styles.kvVal, battery.wakeLockActive && styles.textGreen]}>
                {battery.wakeLockActive ? t('Active') : t('Released')}
              </Text>
            </View>
            <View style={styles.kvRow}>
              <Text style={styles.kvKey}>{t('ADPF hint session')}</Text>
              <Text style={[styles.kvVal, battery.adpfSessionActive && styles.textGreen]}>
                {battery.adpfSessionActive ? t('Active') : t('Idle')}
              </Text>
            </View>
            <View style={styles.kvRow}>
              <Text style={styles.kvKey}>{t('One UI keep-alive')}</Text>
              <Text style={[styles.kvVal, battery.silentKeepAliveActive && styles.textGreen]}>
                {battery.silentKeepAliveActive ? t('Active') : t('Idle')}
              </Text>
            </View>
          </View>
          <Pressable
            style={[styles.secondaryBtn, { marginTop: spacing.md }]}
            onPress={() => {
              const ok = openBatteryOptimizationSettings();
              if (!ok) toast(t('Unable to open battery settings'));
            }}
          >
            <Icon name="battery-charging-outline" size={18} color={colors.text} />
            <Text style={[styles.primaryBtnText, { color: colors.text }]}>
              {t('Open battery settings')}
            </Text>
          </Pressable>

          <Text style={[styles.cardTitle, { marginTop: spacing.lg }]}>
            {t('USB diagnostics & test tone')}
          </Text>
          <View style={styles.supportRow}>
            <Pressable
              style={[styles.secondaryBtn, styles.flex1]}
              onPress={() => {
                copyDiagnosticsLog();
                toast(t('Diagnostics log copied'));
              }}
            >
              <Icon name="duplicate" size={16} color={colors.text} />
              <Text style={[styles.primaryBtnText, { color: colors.text }]}>{t('Copy log')}</Text>
            </Pressable>
            <Pressable
              style={[
                styles.secondaryBtn,
                styles.flex1,
                testToneEnabled && { backgroundColor: colors.accent },
              ]}
              onPress={() => toggleTestTone(!testToneEnabled)}
            >
              <Icon
                name="pulse-outline"
                size={16}
                color={testToneEnabled ? colors.onAccent : colors.text}
              />
              <Text
                style={[
                  styles.primaryBtnText,
                  { color: testToneEnabled ? colors.onAccent : colors.text },
                ]}
              >
                {testToneEnabled ? t('Stop 440 Hz') : t('440 Hz Tone')}
              </Text>
            </Pressable>
          </View>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = themed((c) => {
  const isLight = c.onInverse === '#FFFFFF';
  return {
    safe: { flex: 1, backgroundColor: c.background },
    topBar: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
      gap: spacing.md,
    },
    circleBtn: {
      width: 40,
      height: 40,
      borderRadius: 20,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: c.surfaceHighlight,
    },
    topTitle: {
      flex: 1,
      textAlign: 'center',
      color: c.text,
      fontSize: fontSize.lg,
      fontWeight: '700',
    },
    scroll: {
      paddingHorizontal: spacing.lg,
      paddingBottom: spacing.xl * 2,
      gap: spacing.md,
    },
    card: {
      backgroundColor: c.surface,
      borderRadius: 18,
      padding: spacing.lg,
      borderWidth: 1,
      borderColor: c.border,
      gap: spacing.sm,
    },
    heroCardConnected: {
      borderColor: isLight ? 'rgba(21,128,61,0.45)' : 'rgba(29,185,84,0.45)',
    },
    rowBetween: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.sm,
    },
    flex1: { flex: 1 },
    kicker: {
      color: c.textSecondary,
      fontSize: fontSize.xs,
      fontWeight: '700',
      letterSpacing: 1.2,
      textTransform: 'uppercase',
    },
    cardTitle: {
      color: c.text,
      fontSize: fontSize.md,
      fontWeight: '700',
    },
    heroDevice: {
      color: c.text,
      fontSize: fontSize.xl,
      fontWeight: '700',
      marginTop: 2,
    },
    linkRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
    },
    linkLabel: {
      color: c.textMuted,
      fontSize: fontSize.xs,
      fontWeight: '700',
      letterSpacing: 0.8,
      textTransform: 'uppercase',
    },
    linkValue: {
      color: c.textSecondary,
      fontSize: fontSize.sm,
      fontWeight: '600',
    },
    statusPill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      paddingHorizontal: 10,
      paddingVertical: 4,
      borderRadius: radius.pill,
    },
    pillGreen: { backgroundColor: isLight ? 'rgba(21,128,61,0.12)' : 'rgba(34,197,94,0.16)' },
    pillAmber: { backgroundColor: isLight ? 'rgba(180,83,9,0.12)' : 'rgba(245,158,11,0.16)' },
    pillNeutral: { backgroundColor: c.surfaceHighlight },
    dot: { width: 7, height: 7, borderRadius: 4 },
    dotGreen: { backgroundColor: isLight ? '#15803D' : '#22C55E' },
    dotAmber: { backgroundColor: isLight ? '#B45309' : '#F59E0B' },
    pillText: { color: c.textSecondary, fontSize: fontSize.xs, fontWeight: '600' },
    textGreen: { color: isLight ? '#15803D' : '#22C55E' },
    textAmber: { color: isLight ? '#B45309' : '#F59E0B' },
    statsGrid: {
      flexDirection: 'row',
      gap: spacing.sm,
      marginTop: spacing.xs,
    },
    statCell: {
      flex: 1,
      backgroundColor: c.surfaceHighlight,
      borderRadius: 12,
      padding: spacing.sm,
      gap: 2,
    },
    statLabel: {
      color: c.textMuted,
      fontSize: 10,
      fontWeight: '700',
      letterSpacing: 0.7,
      textTransform: 'uppercase',
    },
    statValue: {
      color: c.text,
      fontSize: fontSize.sm,
      fontWeight: '700',
      fontVariant: ['tabular-nums'],
    },
    transferRow: {
      flexDirection: 'row',
      alignItems: 'flex-end',
      justifyContent: 'space-between',
      gap: spacing.md,
    },
    bigMetric: {
      color: c.text,
      fontSize: 30,
      fontWeight: '700',
      fontVariant: ['tabular-nums'],
    },
    isoBadge: {
      alignItems: 'flex-end',
    },
    isoText: {
      color: c.text,
      fontSize: fontSize.sm,
      fontWeight: '700',
      fontVariant: ['tabular-nums'],
    },
    progressTrack: {
      position: 'relative',
      height: 8,
      borderRadius: radius.pill,
      backgroundColor: c.surfaceHighlight,
      overflow: 'hidden',
      marginTop: 4,
    },
    progressFill: {
      height: '100%',
      borderRadius: radius.pill,
      backgroundColor: c.accent,
    },
    minMarker: {
      position: 'absolute',
      top: 0,
      bottom: 0,
      width: 2,
      backgroundColor: isLight ? 'rgba(15,23,42,0.45)' : 'rgba(255,255,255,0.65)',
    },
    warningBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      backgroundColor: isLight ? 'rgba(180,83,9,0.1)' : 'rgba(245,158,11,0.14)',
      borderRadius: 12,
      padding: spacing.sm,
      borderWidth: 1,
      borderColor: isLight ? 'rgba(180,83,9,0.3)' : 'rgba(245,158,11,0.35)',
    },
    warningText: {
      flex: 1,
      color: isLight ? '#92400E' : '#FCD34D',
      fontSize: fontSize.xs,
      lineHeight: 16,
    },
    fieldLabel: {
      color: c.textSecondary,
      fontSize: fontSize.xs,
      fontWeight: '600',
    },
    chipRow: {
      gap: spacing.xs,
      paddingVertical: 2,
    },
    wrapRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: spacing.xs,
    },
    chip: {
      paddingVertical: 7,
      paddingHorizontal: 13,
      borderRadius: radius.pill,
      backgroundColor: c.surfaceHighlight,
    },
    chipActive: {
      backgroundColor: c.accent,
    },
    chipText: {
      color: c.text,
      fontSize: fontSize.xs,
      fontWeight: '600',
    },
    chipTextActive: {
      color: c.onAccent,
    },
    kvList: { gap: spacing.xs },
    kvRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.md,
    },
    kvKey: { color: c.textSecondary, fontSize: fontSize.sm },
    kvVal: {
      color: c.text,
      fontSize: fontSize.sm,
      fontWeight: '600',
      flexShrink: 1,
      textAlign: 'right',
    },
    footnote: {
      color: c.textMuted,
      fontSize: fontSize.xs,
      marginTop: 2,
    },
    subtle: { color: c.textSecondary, fontSize: fontSize.xs },
    metricInline: {
      color: c.accent,
      fontSize: fontSize.sm,
      fontWeight: '700',
      fontVariant: ['tabular-nums'],
    },
    volSliderWrap: {
      position: 'relative',
    },
    floatingDbWrap: {
      position: 'absolute',
      top: -26,
      left: 0,
      right: 0,
      alignItems: 'center',
      zIndex: 10,
    },
    floatingDbBadge: {
      paddingHorizontal: 10,
      paddingVertical: 3,
      borderRadius: radius.pill,
      backgroundColor: isLight ? 'rgba(21,128,61,0.14)' : 'rgba(34,197,94,0.2)',
      borderWidth: 0.5,
      borderColor: isLight ? 'rgba(21,128,61,0.45)' : 'rgba(34,197,94,0.55)',
    },
    floatingDbText: {
      color: isLight ? '#15803D' : '#4ADE80',
      fontSize: fontSize.xs,
      fontWeight: '700',
      fontVariant: ['tabular-nums'],
    },
    readbackLine: {
      color: c.textSecondary,
      fontSize: fontSize.xs,
      fontWeight: '600',
      fontVariant: ['tabular-nums'],
      marginTop: 2,
    },
    stepperRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
    },
    stepBtn: {
      width: 36,
      height: 36,
      borderRadius: 18,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: c.surfaceHighlight,
    },
    volSlider: {
      flex: 1,
      height: 36,
    },
    volTrack: {
      flex: 1,
      height: 10,
      borderRadius: radius.pill,
      backgroundColor: c.surfaceHighlight,
      overflow: 'hidden',
    },
    volFill: {
      height: '100%',
      borderRadius: radius.pill,
      backgroundColor: c.accent,
    },
    toggleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.md,
      paddingVertical: 4,
    },
    rowLabel: {
      color: c.text,
      fontSize: fontSize.sm,
      fontWeight: '600',
    },
    navLinkRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingVertical: spacing.sm,
      paddingHorizontal: spacing.md,
      borderRadius: 12,
      backgroundColor: c.surfaceHighlight,
      marginTop: 4,
    },
    navLinkText: {
      color: c.text,
      fontSize: fontSize.sm,
      fontWeight: '600',
    },
    primaryBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.xs,
      backgroundColor: c.accent,
      borderRadius: radius.pill,
      paddingVertical: 11,
      paddingHorizontal: spacing.md,
      marginTop: spacing.xs,
    },
    secondaryBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.xs,
      backgroundColor: c.surfaceHighlight,
      borderRadius: radius.pill,
      paddingVertical: 10,
      paddingHorizontal: spacing.md,
    },
    primaryBtnText: {
      color: c.onAccent,
      fontSize: fontSize.sm,
      fontWeight: '700',
    },
    smallBtn: {
      paddingVertical: 5,
      paddingHorizontal: 11,
      borderRadius: radius.pill,
      backgroundColor: c.surfaceHighlight,
    },
    smallBtnText: {
      color: c.text,
      fontSize: fontSize.xs,
      fontWeight: '600',
    },
    supportRow: {
      flexDirection: 'row',
      gap: spacing.sm,
      marginTop: 4,
    },
  };
});
