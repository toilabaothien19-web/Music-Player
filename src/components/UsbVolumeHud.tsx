/**
 * Salt Player–style floating horizontal USB DAC volume HUD (`top: insets.top + 12`)
 * and Mornye-style loud volume confirmation dialog.
 *
 * The HUD appears ONLY when triggered by foreground hardware volume keys
 * (`source === 'foreground_key'`), supports direct slider dragging with a live
 * floating dB readout, shows a lock warning when UAC volume readback reports
 * `hwVolumeLocked === true`, and auto-hides after 1900 ms.
 */
import Slider from '@react-native-community/slider';
import { useEffect, useRef, useState } from 'react';
import { Text, View } from 'react-native';
import Animated, { FadeInUp, FadeOutUp } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Dialog } from '@/components/Dialog';
import Icon from '@/components/Icon';
import { useT } from '@/i18n';
import {
  dbToVolumePercent,
  resolveActiveUsbVolumeMode,
  volumePercentToDb,
} from '@/lib/audiophileVolume';
import { useAudiophile } from '@/store/audiophile';
import { fontSize, radius, spacing, themed } from '@/theme';

const HUD_AUTO_HIDE_MS = 1900;

export function UsbVolumeHud({ inModal = false }: { inModal?: boolean }) {
  const t = useT();
  const insets = useSafeAreaInsets();
  const triggerId = useAudiophile((s) => s.volumeHudTriggerId);
  const signalSheetVisibleCount = useAudiophile((s) => s.signalSheetVisibleCount);
  const connectedDac = useAudiophile((s) => s.connectedDac);
  const hardwareVolumeDb = useAudiophile((s) => s.hardwareVolumeDb);
  const hwVolumeLocked = useAudiophile((s) => s.hwVolumeLocked);
  const volumeControlMode = useAudiophile((s) => s.volumeControlMode);
  const signalPath = useAudiophile((s) => s.signalPath);
  const sliderResetSeq = useAudiophile((s) => s.sliderResetSeq);
  const pendingLoudVolumeDb = useAudiophile((s) => s.pendingLoudVolumeDb);
  const requestSliderVolumeDb = useAudiophile((s) => s.requestSliderVolumeDb);

  const [visible, setVisible] = useState(false);
  const [draggingPct, setDraggingPct] = useState<number | null>(null);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSeenTrigger = useRef(triggerId);

  const clearTimer = () => {
    if (hideTimer.current !== null) {
      clearTimeout(hideTimer.current);
      hideTimer.current = null;
    }
  };

  const scheduleHide = () => {
    clearTimer();
    hideTimer.current = setTimeout(() => {
      setVisible(false);
      hideTimer.current = null;
    }, HUD_AUTO_HIDE_MS);
  };

  useEffect(() => {
    if (triggerId <= 0 || triggerId === lastSeenTrigger.current) return;
    lastSeenTrigger.current = triggerId;
    if (pendingLoudVolumeDb !== null) return;
    setVisible(true);
    if (draggingPct === null) {
      scheduleHide();
    }
    return undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [triggerId, pendingLoudVolumeDb]);

  useEffect(() => {
    if (pendingLoudVolumeDb === null) return;
    clearTimer();
    setDraggingPct(null);
    setVisible(false);
  }, [pendingLoudVolumeDb]);

  useEffect(() => () => clearTimer(), []);

  // Avoid duplicate HUD instances when SignalPathSheet's Modal renders its own overlay copy.
  if (!visible || pendingLoudVolumeDb !== null) return null;
  if (!inModal && signalSheetVisibleCount > 0) return null;

  const resolvedMode = resolveActiveUsbVolumeMode(volumeControlMode, signalPath, connectedDac);
  const modeLabel =
    resolvedMode === 'fixed_100'
      ? t('Fixed 100%')
      : resolvedMode === 'hardware_dac'
        ? 'DAC HW'
        : t('Digital');
  const actualPct = dbToVolumePercent(hardwareVolumeDb);
  const shownPct = draggingPct ?? actualPct;
  const shownDb = draggingPct !== null ? volumePercentToDb(draggingPct) : hardwareVolumeDb;
  const dacName = connectedDac?.productName || signalPath.outputDeviceName || t('USB Audio DAC');
  const dbLabel = shownPct === 0 ? t('Mute') : `${shownDb.toFixed(1)} dB`;

  return (
    <View
      pointerEvents="box-none"
      style={[styles.overlay, { top: insets.top + 12 }]}
    >
      <Animated.View
        entering={FadeInUp.duration(160)}
        exiting={FadeOutUp.duration(150)}
        style={styles.pill}
        onTouchStart={clearTimer}
        onTouchEnd={() => {
          if (draggingPct === null) scheduleHide();
        }}
        onTouchCancel={() => {
          if (draggingPct === null) scheduleHide();
        }}
      >
        <View style={styles.topRow}>
          <View style={styles.deviceWrap}>
            <View style={[styles.statusDot, hwVolumeLocked && styles.statusDotWarn]} />
            <Text style={styles.deviceName} numberOfLines={1}>
              {dacName}
            </Text>
          </View>
          <View style={styles.modeChip}>
            <Text style={styles.modeText}>{modeLabel}</Text>
          </View>
          <Text style={styles.metric}>
            {`${shownPct}% · ${dbLabel}`}
          </Text>
        </View>

        <View style={styles.sliderWrap}>
          {draggingPct !== null ? (
            <View style={styles.floatingDbWrap} pointerEvents="none">
              <View style={styles.floatingDbBadge}>
                <Text style={styles.floatingDbText}>{`${shownPct}% · ${dbLabel}`}</Text>
              </View>
            </View>
          ) : null}

          <View style={styles.sliderRow}>
            <Icon
              name={shownPct === 0 ? 'volume-mute-outline' : 'volume-medium-outline'}
              size={16}
              color="#E5E7EB"
            />
            <Slider
              key={sliderResetSeq}
              style={styles.slider}
              minimumValue={0}
              maximumValue={100}
              step={1}
              value={actualPct}
              minimumTrackTintColor={hwVolumeLocked ? '#F59E0B' : '#22C55E'}
              maximumTrackTintColor="rgba(255,255,255,0.22)"
              thumbTintColor="#FFFFFF"
              onSlidingStart={() => {
                clearTimer();
              }}
              onValueChange={(v) => {
                clearTimer();
                setDraggingPct(Math.round(v));
              }}
              onSlidingComplete={(v) => {
                const rounded = Math.round(v);
                setDraggingPct(null);
                requestSliderVolumeDb(volumePercentToDb(rounded));
                scheduleHide();
              }}
            />
          </View>
        </View>

        {hwVolumeLocked ? (
          <View style={styles.lockRow}>
            <Icon name="lock-closed-outline" size={12} color="#FBBF24" />
            <Text style={styles.lockText} numberOfLines={1}>
              {t('DAC locked UAC volume at 0.0 dB')}
            </Text>
          </View>
        ) : null}
      </Animated.View>
    </View>
  );
}

export function LoudVolumeConfirmDialog() {
  const t = useT();
  const pendingLoudVolumeDb = useAudiophile((s) => s.pendingLoudVolumeDb);
  const loudVolumeThresholdPct = useAudiophile((s) => s.loudVolumeThresholdPct);
  const confirmPendingLoudVolume = useAudiophile((s) => s.confirmPendingLoudVolume);
  const cancelPendingLoudVolume = useAudiophile((s) => s.cancelPendingLoudVolume);

  return (
    <Dialog
      visible={pendingLoudVolumeDb !== null}
      title={t('Confirm loud volume')}
      message={t('Volume above {pct}% may damage hearing. Do you want to continue?', {
        pct: loudVolumeThresholdPct,
      })}
      confirmLabel={t('Continue')}
      destructive
      onCancel={cancelPendingLoudVolume}
      onConfirm={confirmPendingLoudVolume}
    />
  );
}

const styles = themed(() => ({
  overlay: {
    position: 'absolute',
    left: spacing.md,
    right: spacing.md,
    alignItems: 'center',
    zIndex: 9999,
    elevation: 24,
  },
  pill: {
    width: '100%',
    maxWidth: 380,
    backgroundColor: 'rgba(18,20,24,0.95)',
    borderRadius: radius.lg,
    borderWidth: 0.75,
    borderColor: 'rgba(255,255,255,0.16)',
    paddingHorizontal: spacing.md,
    paddingTop: spacing.sm + 2,
    paddingBottom: spacing.xs + 2,
    shadowColor: '#000000',
    shadowOpacity: 0.35,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 6 },
    elevation: 24,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
  },
  deviceWrap: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
    backgroundColor: '#22C55E',
  },
  statusDotWarn: {
    backgroundColor: '#F59E0B',
  },
  deviceName: {
    flexShrink: 1,
    color: '#F9FAFB',
    fontSize: fontSize.xs,
    fontWeight: '700',
  },
  modeChip: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: radius.sm,
    backgroundColor: 'rgba(255,255,255,0.12)',
  },
  modeText: {
    color: '#E5E7EB',
    fontSize: 10,
    fontWeight: '700',
  },
  metric: {
    color: '#D1D5DB',
    fontSize: fontSize.xs,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  sliderWrap: {
    position: 'relative',
  },
  floatingDbWrap: {
    position: 'absolute',
    top: -28,
    left: 0,
    right: 0,
    alignItems: 'center',
    zIndex: 10,
  },
  floatingDbBadge: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: radius.pill,
    backgroundColor: 'rgba(18,20,24,0.94)',
    borderWidth: 0.75,
    borderColor: 'rgba(34,197,94,0.65)',
  },
  floatingDbText: {
    color: '#4ADE80',
    fontSize: 11,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
  sliderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    marginTop: 2,
  },
  slider: {
    flex: 1,
    height: 34,
  },
  lockRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    marginTop: 2,
    marginBottom: 4,
  },
  lockText: {
    flex: 1,
    color: '#FBBF24',
    fontSize: 11,
    fontWeight: '600',
  },
}));
