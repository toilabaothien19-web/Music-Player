/**
 * Proactive bottom sheet shown when a USB DAC / dongle connects in USB
 * Exclusive mode so the user can choose how phone volume buttons behave
 * (Hardware DAC gain, Software/Digital volume, or Fixed 0 dB / Bit-Perfect).
 */
import { useEffect, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';

import Icon from '@/components/Icon';
import { SheetModal } from '@/components/SheetModal';
import { useT } from '@/i18n';
import { haptic } from '@/lib/haptics';
import { useAudiophile } from '@/store/audiophile';
import { colors, fontSize, radius, spacing, themed, useTheme } from '@/theme';

type VolumeChoice = 'dac_hardware' | 'digital' | 'fixed_100';

export function UsbVolumePromptModal() {
  useTheme();
  const t = useT();
  const dac = useAudiophile((s) => s.usbVolumePromptDac);
  const dismiss = useAudiophile((s) => s.dismissUsbVolumePrompt);
  const applyChoice = useAudiophile((s) => s.applyUsbVolumeChoice);

  const hasHwVol = !!dac?.hasVolumeControl;
  const [choice, setChoice] = useState<VolumeChoice>('dac_hardware');
  const [dontAskAgain, setDontAskAgain] = useState(false);

  useEffect(() => {
    if (!dac) return;
    setChoice(dac.hasVolumeControl ? 'dac_hardware' : 'digital');
    setDontAskAgain(false);
  }, [dac]);

  const options: {
    value: VolumeChoice;
    title: string;
    description: string;
    badge?: { text: string; ok: boolean };
    warning?: string;
  }[] = [
    {
      value: 'dac_hardware',
      title: t('Hardware volume'),
      description: t('Phone volume buttons control DAC internal gain'),
      badge: hasHwVol
        ? { text: t('DAC supports hardware volume'), ok: true }
        : { text: t('Not supported by this dongle'), ok: false },
    },
    {
      value: 'digital',
      title: t('Software / Digital volume'),
      description: t(
        'Phone volume buttons adjust digital volume in-app. Ideal for dongles without physical buttons; reducing below 0 dB disables Bit-Perfect.',
      ),
    },
    {
      value: 'fixed_100',
      title: t('Fixed 0 dB / Bit-Perfect'),
      description: t(
        'Full-scale 0 dB output; use the physical volume buttons or knob on your DAC.',
      ),
      warning: t(
        'Warning: Outputs 100% (0 dB) — may damage hearing if your dongle has no physical volume buttons.',
      ),
    },
  ];

  return (
    <SheetModal visible={!!dac} onClosed={dismiss} maxSheetHeight="88%">
      {(close) => (
        <View style={styles.sheet}>
          <View style={styles.header}>
            <View style={styles.iconWrap}>
              <Icon name="hardware-chip-outline" size={22} color={colors.accent} />
            </View>
            <View style={styles.headerText}>
              <Text style={styles.title} numberOfLines={1}>
                {t('USB DAC volume mode')}
              </Text>
              <Text style={styles.subtitle} numberOfLines={1}>
                {dac
                  ? `${dac.productName} · ${dac.vidPid}${dac.uacVersion ? ` · ${dac.uacVersion}` : ''}`
                  : ''}
              </Text>
            </View>
          </View>

          <View style={[styles.capBanner, hasHwVol ? styles.capOk : styles.capWarn]}>
            <Icon
              name={hasHwVol ? 'checkmark-circle-outline' : 'alert-circle-outline'}
              size={16}
              color={hasHwVol ? '#4ADE80' : '#FBBF24'}
            />
            <Text style={[styles.capText, hasHwVol ? styles.textOk : styles.textWarn]}>
              {hasHwVol
                ? t('DAC supports hardware volume')
                : t('Not supported by this dongle')}
            </Text>
          </View>

          <ScrollView style={styles.scroll} showsVerticalScrollIndicator={false}>
            <View style={styles.options}>
              {options.map((opt) => {
                const selected = choice === opt.value;
                return (
                  <Pressable
                    key={opt.value}
                    accessibilityRole="radio"
                    accessibilityState={{ selected }}
                    onPress={() => {
                      haptic('light');
                      setChoice(opt.value);
                    }}
                    style={({ pressed }) => [
                      styles.optionCard,
                      selected && styles.optionCardSelected,
                      pressed && styles.pressed,
                    ]}
                  >
                    <View style={[styles.radio, selected && styles.radioSelected]}>
                      {selected ? <View style={styles.radioInner} /> : null}
                    </View>
                    <View style={styles.optionBody}>
                      <Text style={styles.optionTitle}>{opt.title}</Text>
                      <Text style={styles.optionDesc}>{opt.description}</Text>
                      {opt.badge ? (
                        <View
                          style={[
                            styles.badge,
                            opt.badge.ok ? styles.capOk : styles.capWarn,
                          ]}
                        >
                          <Text
                            style={[
                              styles.badgeText,
                              opt.badge.ok ? styles.textOk : styles.textWarn,
                            ]}
                          >
                            {opt.badge.text}
                          </Text>
                        </View>
                      ) : null}
                      {opt.warning ? (
                        <View style={styles.warningBox}>
                          <Icon name="warning-outline" size={14} color="#EF4444" />
                          <Text style={styles.warningText}>{opt.warning}</Text>
                        </View>
                      ) : null}
                    </View>
                  </Pressable>
                );
              })}
            </View>

            <Pressable
              accessibilityRole="checkbox"
              accessibilityState={{ checked: dontAskAgain }}
              onPress={() => {
                haptic('light');
                setDontAskAgain((v) => !v);
              }}
              style={({ pressed }) => [styles.checkboxRow, pressed && styles.pressed]}
            >
              <View style={[styles.checkbox, dontAskAgain && styles.checkboxChecked]}>
                {dontAskAgain ? (
                  <Icon name="checkmark" size={14} color={colors.onAccent} />
                ) : null}
              </View>
              <Text style={styles.checkboxLabel}>{t("Don't ask again")}</Text>
            </Pressable>

            {dontAskAgain ? (
              <View style={styles.hintBanner}>
                <Icon name="information-circle-outline" size={16} color={colors.accent} />
                <Text style={styles.hintText}>
                  {t(
                    'You can re-enable or change this anytime in Settings → Audio Engine & USB DAC → Ask volume mode on USB DAC connect.',
                  )}
                </Text>
              </View>
            ) : null}
          </ScrollView>

          <View style={styles.actions}>
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                haptic('light');
                close();
              }}
              style={({ pressed }) => [styles.secondaryBtn, pressed && styles.pressed]}
            >
              <Text style={styles.secondaryBtnText}>{t('Not now')}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                haptic('light');
                close(() => applyChoice(choice, dontAskAgain));
              }}
              style={({ pressed }) => [styles.primaryBtn, pressed && styles.pressed]}
            >
              <Text style={styles.primaryBtnText}>{t('Apply')}</Text>
            </Pressable>
          </View>
        </View>
      )}
    </SheetModal>
  );
}

const styles = themed((colors) => ({
  sheet: {
    maxHeight: '100%',
    gap: spacing.md,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  iconWrap: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: colors.accent + '22',
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerText: {
    flex: 1,
    gap: 2,
  },
  title: {
    color: colors.text,
    fontSize: fontSize.lg,
    fontWeight: '700',
  },
  subtitle: {
    color: colors.textSecondary,
    fontSize: fontSize.xs,
  },
  capBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
    paddingVertical: spacing.xs + 2,
    paddingHorizontal: spacing.md,
    borderRadius: radius.md,
  },
  capOk: {
    backgroundColor: 'rgba(34,197,94,0.14)',
  },
  capWarn: {
    backgroundColor: 'rgba(245,158,11,0.14)',
  },
  capText: {
    fontSize: fontSize.xs,
    fontWeight: '600',
  },
  textOk: {
    color: '#4ADE80',
  },
  textWarn: {
    color: '#FBBF24',
  },
  scroll: {
    maxHeight: 380,
  },
  options: {
    gap: spacing.sm,
  },
  optionCard: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.md,
    padding: spacing.md,
    borderRadius: radius.md,
    backgroundColor: colors.surfaceHighlight,
    borderWidth: 1,
    borderColor: 'transparent',
  },
  optionCardSelected: {
    borderColor: colors.accent,
    backgroundColor: colors.accent + '14',
  },
  radio: {
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 2,
    borderColor: colors.textMuted,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 2,
  },
  radioSelected: {
    borderColor: colors.accent,
  },
  radioInner: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: colors.accent,
  },
  optionBody: {
    flex: 1,
    gap: 4,
  },
  optionTitle: {
    color: colors.text,
    fontSize: fontSize.sm,
    fontWeight: '700',
  },
  optionDesc: {
    color: colors.textSecondary,
    fontSize: fontSize.xs,
    lineHeight: 17,
  },
  badge: {
    alignSelf: 'flex-start',
    paddingHorizontal: spacing.xs + 2,
    paddingVertical: 2,
    borderRadius: radius.pill,
    marginTop: 2,
  },
  badgeText: {
    fontSize: 10,
    fontWeight: '700',
  },
  checkboxRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.md,
  },
  checkbox: {
    width: 20,
    height: 20,
    borderRadius: 5,
    borderWidth: 1.5,
    borderColor: colors.textMuted,
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkboxChecked: {
    backgroundColor: colors.accent,
    borderColor: colors.accent,
  },
  checkboxLabel: {
    color: colors.text,
    fontSize: fontSize.sm,
    fontWeight: '500',
  },
  hintBanner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.xs + 2,
    padding: spacing.md,
    borderRadius: radius.md,
    backgroundColor: colors.accent + '18',
    borderWidth: 1,
    borderColor: colors.accent + '44',
    marginBottom: spacing.xs,
  },
  hintText: {
    flex: 1,
    color: colors.text,
    fontSize: fontSize.xs,
    lineHeight: 18,
  },
  actions: {
    flexDirection: 'row',
    gap: spacing.sm,
    paddingTop: spacing.xs,
  },
  secondaryBtn: {
    flex: 1,
    height: 46,
    borderRadius: radius.pill,
    backgroundColor: colors.surfaceHighlight,
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryBtnText: {
    color: colors.text,
    fontSize: fontSize.sm,
    fontWeight: '600',
  },
  primaryBtn: {
    flex: 1,
    height: 46,
    borderRadius: radius.pill,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryBtnText: {
    color: colors.onAccent,
    fontSize: fontSize.sm,
    fontWeight: '700',
  },
  warningBox: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.xs,
    marginTop: 4,
    paddingHorizontal: spacing.xs + 2,
    paddingVertical: 5,
    borderRadius: radius.sm,
    backgroundColor: 'rgba(239,68,68,0.14)',
    borderWidth: 0.5,
    borderColor: 'rgba(239,68,68,0.45)',
  },
  warningText: {
    flex: 1,
    color: '#EF4444',
    fontSize: 11,
    fontWeight: '600',
    lineHeight: 15,
  },
  pressed: {
    opacity: 0.72,
  },
}));
