/**
 * Spotify-style left slide-out navigation drawer opened from the circular
 * avatar button on Home, Search, and Library.
 */
import { useEffect, useState } from 'react';
import {
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { ConnectionProbeSheet } from '@/components/ConnectionProbeSheet';
import Icon from '@/components/Icon';
import { ProfileAvatar } from '@/components/ProfileAvatar';
import { useScreenSize } from '@/hooks/useScreenSize';
import { useT } from '@/i18n';
import {
  probeActiveServer,
  type ConnectionProbeReport,
  type RouteKind,
} from '@/lib/connectionProbe';
import { haptic } from '@/lib/haptics';
import { requestAddProfile } from '@/lib/loginIntent';
import { isActiveProfile } from '@/lib/profileIdentity';
import { pushOnce } from '@/lib/pushOnce';
import { serverName } from '@/lib/serverLogo';
import { useAudiophile } from '@/store/audiophile';
import { useAuthStore } from '@/store/auth';
import { avatarKey } from '@/store/avatars';
import { useDrawer } from '@/store/drawer';
import { colors, fontSize, radius, spacing, themed, useTheme } from '@/theme';

const ANIM_MS = 220;

function audioBadgeLabel(
  connectedDac: boolean,
  outputMode: string | undefined,
): string {
  const mode = (outputMode ?? '').toUpperCase();
  if (connectedDac || mode.includes('USB')) return 'USB DAC';
  if (mode.includes('DIRECT')) return 'Direct';
  if (mode.includes('OPENSL')) return 'OpenSL ES';
  if (mode.includes('AUDIOTRACK')) return 'AudioTrack';
  return 'AAudio';
}

function routeShortLabel(kind: RouteKind): string {
  if (kind === 'lan') return 'LAN';
  if (kind === 'tailscale') return 'Tailscale';
  return 'Public';
}

export function AppDrawer() {
  useTheme();
  const t = useT();
  const insets = useSafeAreaInsets();
  const { width: screenW } = useScreenSize();
  const drawerW = Math.min(320, Math.round(screenW * 0.82));

  const open = useDrawer((s) => s.open);
  const closeDrawer = useDrawer((s) => s.closeDrawer);

  const auth = useAuthStore((s) => s.auth);
  const logout = useAuthStore((s) => s.logout);
  const connectedDac = useAudiophile((s) => s.connectedDac);
  const outputMode = useAudiophile((s) => s.signalPath.outputMode);

  const [closing, setClosing] = useState(false);
  const [probeOpen, setProbeOpen] = useState(false);
  const [probeLoading, setProbeLoading] = useState(false);
  const [probeReport, setProbeReport] = useState<ConnectionProbeReport | null>(null);
  const progress = useSharedValue(0);

  const visible = open || closing;

  useEffect(() => {
    if (open) {
      progress.value = withTiming(1, { duration: ANIM_MS });
    }
  }, [open, progress]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setProbeLoading(true);
    void probeActiveServer(auth, 4000)
      .then((res) => {
        if (alive) setProbeReport(res);
      })
      .finally(() => {
        if (alive) setProbeLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open, auth]);

  const backdropStyle = useAnimatedStyle(() => ({
    opacity: progress.value * 0.62,
  }));

  const panelStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: (progress.value - 1) * drawerW }],
  }));

  const dismiss = (after?: () => void) => {
    setClosing(true);
    progress.value = withTiming(0, { duration: ANIM_MS }, (finished) => {
      if (finished) {
        scheduleOnRN(setClosing, false);
        scheduleOnRN(closeDrawer);
        if (after) scheduleOnRN(after);
      }
    });
  };

  const navigateTo = (href: string) => {
    haptic('light');
    dismiss(() => pushOnce(href));
  };

  const handleAddAccount = () => {
    haptic('light');
    dismiss(() => {
      const st = useAuthStore.getState();
      const current = st.profiles.find((p) => isActiveProfile(p, st)) ?? null;
      requestAddProfile(current);
      void logout();
    });
  };

  const handleOpenProbe = () => {
    haptic('light');
    dismiss(() => setProbeOpen(true));
  };

  const badge = audioBadgeLabel(!!connectedDac, outputMode);
  const displayName = auth ? auth.username : t('Local profile');
  const subtitle = auth ? serverName(auth.serverType) : t('Music on your device');

  const primaryProbe = probeReport?.primaryResult ?? null;
  const probeDotColor = !auth
    ? '#22C55E'
    : probeLoading && !probeReport
      ? colors.textMuted
      : probeReport?.summaryStatus === 'ok'
        ? '#22C55E'
        : probeReport?.summaryStatus === 'degraded'
          ? '#F59E0B'
          : '#EF4444';
  const probePillText = !auth
    ? t('Local mode')
    : probeLoading && !probeReport
      ? t('Checking…')
      : primaryProbe?.status === 'ok'
        ? `${routeShortLabel(primaryProbe.routeKind)} · ${primaryProbe.latencyMs ?? 0} ms`
        : primaryProbe?.status === 'auth_error'
          ? `${routeShortLabel(primaryProbe.routeKind)} · ${t('Auth')}`
          : t('Blocked / Offline');

  return (
    <>
      {visible ? (
        <Modal
          visible={visible}
          transparent
          animationType="none"
          statusBarTranslucent
          onRequestClose={() => dismiss()}
        >
          <View style={styles.root}>
            <Animated.View style={[styles.backdrop, backdropStyle]}>
              <Pressable
                style={StyleSheet.absoluteFill}
                accessibilityRole="button"
                accessibilityLabel={t('Close')}
                onPress={() => dismiss()}
              />
            </Animated.View>

            <Animated.View
              style={[
                styles.panel,
                {
                  width: drawerW,
                  paddingTop: insets.top + spacing.lg,
                  paddingBottom: insets.bottom + spacing.lg,
                },
                panelStyle,
              ]}
            >
              <View style={styles.header}>
                <Pressable
                  accessibilityRole="button"
                  style={({ pressed }) => [styles.profileRow, pressed && styles.pressed]}
                  onPress={() => navigateTo('/settings/profile')}
                >
                  <ProfileAvatar
                    photoKey={avatarKey(auth)}
                    name={auth?.username}
                    serverType={auth?.serverType}
                    size={52}
                    ringColor={colors.surface}
                    auth={auth}
                  />
                  <View style={styles.profileText}>
                    <Text style={styles.profileName} numberOfLines={1}>
                      {displayName}
                    </Text>
                    <Text style={styles.profileSub} numberOfLines={1}>
                      {subtitle}
                    </Text>
                    <Text style={styles.viewProfile}>{t('View profile')}</Text>
                  </View>
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  style={({ pressed }) => [styles.probeCard, pressed && styles.pressed]}
                  onPress={handleOpenProbe}
                >
                  <View style={[styles.probeDot, { backgroundColor: probeDotColor }]} />
                  <Text style={styles.probeLabel} numberOfLines={1}>
                    {t('Connection check')}
                  </Text>
                  <Text style={styles.probeValue} numberOfLines={1}>
                    {probePillText}
                  </Text>
                  <Icon name="chevron-forward" size={14} color={colors.textMuted} />
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  style={({ pressed }) => [styles.addAccountBtn, pressed && styles.pressed]}
                  onPress={handleAddAccount}
                >
                  <Icon name="add" size={18} color={colors.text} />
                  <Text style={styles.addAccountText} numberOfLines={1}>
                    {t('Add account or server')}
                  </Text>
                </Pressable>
              </View>

              <View style={styles.divider} />

              <View style={styles.menu}>
                <Pressable
                  accessibilityRole="button"
                  style={({ pressed }) => [styles.row, pressed && styles.pressed]}
                  onPress={() => navigateTo('/settings/sources')}
                >
                  <Icon name="library-outline" size={22} color={colors.text} />
                  <Text style={styles.rowLabel} numberOfLines={1}>
                    {t('Music sources')}
                  </Text>
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  style={({ pressed }) => [styles.row, pressed && styles.pressed]}
                  onPress={() => navigateTo('/settings/usb-exclusive')}
                >
                  <Icon
                    name={connectedDac ? 'hardware-chip-outline' : 'headset-outline'}
                    size={22}
                    color={connectedDac ? colors.accent : colors.text}
                  />
                  <Text style={styles.rowLabel} numberOfLines={1}>
                    {t('Audio Engine & USB Exclusive')}
                  </Text>
                  <View style={[styles.badge, connectedDac && styles.badgeActive]}>
                    <Text
                      style={[styles.badgeText, connectedDac && styles.badgeTextActive]}
                      numberOfLines={1}
                    >
                      {badge}
                    </Text>
                  </View>
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  style={({ pressed }) => [styles.row, pressed && styles.pressed]}
                  onPress={() => navigateTo('/wrapped')}
                >
                  <Icon name="sparkles-outline" size={22} color={colors.text} />
                  <Text style={styles.rowLabel} numberOfLines={1}>
                    {t('Listening stats')}
                  </Text>
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  style={({ pressed }) => [styles.row, pressed && styles.pressed]}
                  onPress={() => navigateTo('/history')}
                >
                  <Icon name="time-outline" size={22} color={colors.text} />
                  <Text style={styles.rowLabel} numberOfLines={1}>
                    {t('Recents')}
                  </Text>
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  style={({ pressed }) => [styles.row, pressed && styles.pressed]}
                  onPress={() => navigateTo('/settings')}
                >
                  <Icon name="settings-outline" size={22} color={colors.text} />
                  <Text style={styles.rowLabel} numberOfLines={1}>
                    {t('Settings')}
                  </Text>
                </Pressable>
              </View>
            </Animated.View>
          </View>
        </Modal>
      ) : null}

      <ConnectionProbeSheet
        visible={probeOpen}
        initialReport={probeReport}
        onReport={setProbeReport}
        onClose={() => setProbeOpen(false)}
      />
    </>
  );
}

const styles = themed((colors) => ({
  root: {
    flex: 1,
    flexDirection: 'row',
  },
  backdrop: {
    ...StyleSheet.absoluteFill,
    backgroundColor: '#000000',
  },
  panel: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    backgroundColor: colors.surface,
    borderRightWidth: StyleSheet.hairlineWidth,
    borderRightColor: colors.border,
  },
  header: {
    paddingHorizontal: spacing.lg,
    gap: spacing.md,
  },
  profileRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  profileText: {
    flex: 1,
    gap: 2,
  },
  profileName: {
    color: colors.text,
    fontSize: fontSize.lg,
    fontWeight: '700',
  },
  profileSub: {
    color: colors.textSecondary,
    fontSize: fontSize.xs,
  },
  viewProfile: {
    color: colors.textMuted,
    fontSize: fontSize.xs,
    fontWeight: '500',
    marginTop: 2,
  },
  probeCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
    paddingVertical: spacing.xs + 4,
    paddingHorizontal: spacing.md,
    borderRadius: radius.md,
    backgroundColor: colors.surfaceHighlight,
  },
  probeDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  probeLabel: {
    color: colors.text,
    fontSize: fontSize.xs,
    fontWeight: '600',
  },
  probeValue: {
    flex: 1,
    color: colors.textSecondary,
    fontSize: fontSize.xs,
    textAlign: 'right',
  },
  addAccountBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: spacing.xs,
    paddingVertical: spacing.xs + 2,
    paddingHorizontal: spacing.md,
    borderRadius: radius.pill,
    backgroundColor: colors.surfaceHighlight,
  },
  addAccountText: {
    color: colors.text,
    fontSize: fontSize.sm,
    fontWeight: '600',
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.border,
    marginVertical: spacing.lg,
  },
  menu: {
    paddingHorizontal: spacing.sm,
    gap: 2,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.md,
    borderRadius: radius.md,
  },
  rowLabel: {
    flex: 1,
    color: colors.text,
    fontSize: fontSize.md,
    fontWeight: '500',
  },
  badge: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 3,
    borderRadius: radius.pill,
    backgroundColor: colors.accent + '22',
  },
  badgeActive: {
    backgroundColor: colors.accent,
  },
  badgeText: {
    color: colors.accent,
    fontSize: 11,
    fontWeight: '700',
  },
  badgeTextActive: {
    color: colors.onAccent,
  },
  pressed: {
    opacity: 0.72,
  },
}));
