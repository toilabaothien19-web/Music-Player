/**
 * Bottom sheet showing live reachability checks across LAN, Tailscale/VPN, and
 * Public/Cloudflare Tunnel URLs for the active profile, plus a quick custom URL
 * probe input.
 */
import { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';

import Icon from '@/components/Icon';
import { SheetModal } from '@/components/SheetModal';
import { useT } from '@/i18n';
import {
  probeActiveServer,
  probeSingleUrl,
  readNetworkContext,
  type ConnectionProbeReport,
  type ProbeFailureKind,
  type RouteKind,
  type UrlProbeResult,
} from '@/lib/connectionProbe';
import { haptic } from '@/lib/haptics';
import { pushOnce } from '@/lib/pushOnce';
import { useAuthStore } from '@/store/auth';
import { colors, fontSize, radius, spacing, themed, useTheme } from '@/theme';

function routeLabel(kind: RouteKind, t: (k: string) => string): string {
  switch (kind) {
    case 'lan':
      return t('LAN');
    case 'tailscale':
      return t('Tailscale');
    default:
      return t('Public');
  }
}

function failureMessage(
  kind: ProbeFailureKind | undefined,
  httpStatus: number | undefined,
  t: (k: string, p?: Record<string, string | number>) => string,
): string {
  switch (kind) {
    case 'offline':
      return t('Device is offline');
    case 'lan_off_network':
      return t('Local IP unreachable (currently on mobile data / different Wi-Fi)');
    case 'tailscale_down':
      return t('Tailscale / VPN unreachable — check Tailscale app or subnet route');
    case 'dns':
      return t('DNS lookup failed');
    case 'tls':
      return t('TLS/SSL certificate error');
    case 'timeout':
      return t('Connection timed out (firewall / tunnel down)');
    case 'server_5xx':
      return httpStatus
        ? t('HTTP {code} / Cloudflare Tunnel offline', { code: httpStatus })
        : t('HTTP 5xx / Cloudflare Tunnel offline');
    case 'auth':
      return httpStatus
        ? t('HTTP {code} (auth/token expired)', { code: httpStatus })
        : t('HTTP 401/403 (auth/token expired)');
    case 'http_error':
      return httpStatus ? `HTTP ${httpStatus}` : t('Blocked / Offline');
    default:
      return t('Blocked / Offline');
  }
}

function statusDotColor(status: UrlProbeResult['status']): string {
  if (status === 'ok') return '#22C55E';
  if (status === 'auth_error' || status === 'blocked') return '#F59E0B';
  return '#EF4444';
}

function networkLabel(type: string, t: (k: string) => string): string {
  switch (type) {
    case 'Wi-Fi':
      return 'Wi-Fi';
    case 'Mobile data':
      return t('Mobile data');
    case 'VPN':
      return 'VPN';
    case 'Offline':
      return t('Offline');
    case 'Ethernet':
      return 'Ethernet';
    default:
      return t('Unknown');
  }
}

function ProbeRow({
  item,
  t,
}: {
  item: UrlProbeResult;
  t: (k: string, p?: Record<string, string | number>) => string;
}) {
  const dotColor = statusDotColor(item.status);
  const statusText =
    item.status === 'ok'
      ? t('Reachable · {ms} ms', { ms: item.latencyMs ?? 0 })
      : failureMessage(item.failureKind, item.httpStatus, t);

  return (
    <View style={styles.resultCard}>
      <View style={styles.resultTop}>
        <View style={[styles.dot, { backgroundColor: dotColor }]} />
        <Text style={styles.resultHost} numberOfLines={1}>
          {item.host}
        </Text>
        <View style={styles.routeChip}>
          <Text style={styles.routeChipText}>{routeLabel(item.routeKind, t)}</Text>
        </View>
        {item.active ? (
          <View style={styles.activeChip}>
            <Text style={styles.activeChipText}>{t('Active')}</Text>
          </View>
        ) : null}
      </View>
      <Text style={styles.resultUrl} numberOfLines={1}>
        {item.url}
      </Text>
      <Text
        style={[
          styles.resultStatus,
          item.status === 'ok'
            ? styles.statusOk
            : item.status === 'unreachable'
              ? styles.statusErr
              : styles.statusWarn,
        ]}
      >
        {statusText}
      </Text>
      {item.detail && item.status !== 'ok' ? (
        <Text style={styles.resultDetail} numberOfLines={2}>
          {item.detail}
        </Text>
      ) : null}
    </View>
  );
}

export function ConnectionProbeSheet({
  visible,
  initialReport,
  onReport,
  onClose,
}: {
  visible: boolean;
  initialReport: ConnectionProbeReport | null;
  onReport?: (report: ConnectionProbeReport) => void;
  onClose: () => void;
}) {
  useTheme();
  const t = useT();
  const auth = useAuthStore((s) => s.auth);

  const [report, setReport] = useState<ConnectionProbeReport | null>(initialReport);
  const [running, setRunning] = useState(false);
  const [customUrl, setCustomUrl] = useState('');
  const [customRunning, setCustomRunning] = useState(false);
  const [customResult, setCustomResult] = useState<UrlProbeResult | null>(null);

  useEffect(() => {
    if (initialReport) setReport(initialReport);
  }, [initialReport]);

  const runProbe = async () => {
    setRunning(true);
    try {
      const next = await probeActiveServer(auth);
      setReport(next);
      onReport?.(next);
    } finally {
      setRunning(false);
    }
  };

  useEffect(() => {
    if (!visible) return;
    let alive = true;
    setRunning(true);
    void probeActiveServer(auth)
      .then((next) => {
        if (!alive) return;
        setReport(next);
        onReport?.(next);
      })
      .finally(() => {
        if (alive) setRunning(false);
      });
    return () => {
      alive = false;
    };
  }, [visible, auth, onReport]);

  const testCustomUrl = async () => {
    const trimmed = customUrl.trim();
    if (!trimmed || customRunning) return;
    haptic('light');
    setCustomRunning(true);
    try {
      const net = await readNetworkContext();
      const res = await probeSingleUrl(trimmed, null, net);
      setCustomResult(res);
    } finally {
      setCustomRunning(false);
    }
  };

  return (
    <SheetModal visible={visible} onClosed={onClose} maxSheetHeight="88%">
      {(close) => (
        <View style={styles.sheet}>
          <View style={styles.header}>
            <View style={styles.headerText}>
              <Text style={styles.title}>{t('Connection check')}</Text>
              <Text style={styles.subtitle}>
                {auth
                  ? auth.username
                  : t('Local profile')}
                {report
                  ? ` · ${networkLabel(report.network.networkType, t)}`
                  : ''}
              </Text>
            </View>
            {running ? <ActivityIndicator size="small" color={colors.accent} /> : null}
          </View>

          <ScrollView
            style={styles.scroll}
            contentContainerStyle={styles.scrollContent}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            {report && report.results.length > 0 ? (
              report.results.map((item) => (
                <ProbeRow key={item.url} item={item} t={t} />
              ))
            ) : !auth ? (
              <View style={styles.emptyCard}>
                <Icon name="phone-portrait-outline" size={20} color={colors.textSecondary} />
                <Text style={styles.emptyText}>
                  {t('Using local device library. Enter any URL below to test reachability.')}
                </Text>
              </View>
            ) : running ? (
              <View style={styles.emptyCard}>
                <ActivityIndicator size="small" color={colors.accent} />
                <Text style={styles.emptyText}>{t('Checking connection…')}</Text>
              </View>
            ) : (
              <View style={styles.emptyCard}>
                <Icon name="alert-circle-outline" size={20} color={colors.textSecondary} />
                <Text style={styles.emptyText}>{t('No server URLs configured.')}</Text>
              </View>
            )}

            <View style={styles.customBox}>
              <Text style={styles.customLabel}>{t('Test custom URL')}</Text>
              <View style={styles.customRow}>
                <TextInput
                  value={customUrl}
                  onChangeText={setCustomUrl}
                  placeholder="https://music.example.com"
                  placeholderTextColor={colors.textMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  returnKeyType="go"
                  onSubmitEditing={() => void testCustomUrl()}
                  style={styles.input}
                />
                <Pressable
                  accessibilityRole="button"
                  disabled={!customUrl.trim() || customRunning}
                  onPress={() => void testCustomUrl()}
                  style={({ pressed }) => [
                    styles.testBtn,
                    (!customUrl.trim() || customRunning) && styles.disabled,
                    pressed && styles.pressed,
                  ]}
                >
                  {customRunning ? (
                    <ActivityIndicator size="small" color={colors.onAccent} />
                  ) : (
                    <Text style={styles.testBtnText}>{t('Test URL')}</Text>
                  )}
                </Pressable>
              </View>
              {customResult ? <ProbeRow item={customResult} t={t} /> : null}
            </View>
          </ScrollView>

          <View style={styles.actions}>
            <Pressable
              accessibilityRole="button"
              disabled={running}
              onPress={() => {
                haptic('light');
                void runProbe();
              }}
              style={({ pressed }) => [
                styles.primaryBtn,
                running && styles.disabled,
                pressed && styles.pressed,
              ]}
            >
              <Icon name="refresh" size={16} color={colors.onAccent} />
              <Text style={styles.primaryBtnText}>{t('Run check')}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() => close(() => pushOnce('/settings/network'))}
              style={({ pressed }) => [styles.secondaryBtn, pressed && styles.pressed]}
            >
              <Icon name="settings-outline" size={16} color={colors.text} />
              <Text style={styles.secondaryBtnText}>{t('Network settings')}</Text>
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
    justifyContent: 'space-between',
    gap: spacing.md,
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
  scroll: {
    maxHeight: 380,
  },
  scrollContent: {
    gap: spacing.sm,
    paddingBottom: spacing.xs,
  },
  resultCard: {
    backgroundColor: colors.surfaceHighlight,
    borderRadius: radius.md,
    padding: spacing.md,
    gap: 4,
  },
  resultTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  resultHost: {
    flex: 1,
    color: colors.text,
    fontSize: fontSize.sm,
    fontWeight: '700',
  },
  routeChip: {
    paddingHorizontal: spacing.xs + 2,
    paddingVertical: 2,
    borderRadius: radius.pill,
    backgroundColor: colors.surface,
  },
  routeChipText: {
    color: colors.textSecondary,
    fontSize: 10,
    fontWeight: '700',
  },
  activeChip: {
    paddingHorizontal: spacing.xs + 2,
    paddingVertical: 2,
    borderRadius: radius.pill,
    backgroundColor: colors.accent + '28',
  },
  activeChipText: {
    color: colors.accent,
    fontSize: 10,
    fontWeight: '700',
  },
  resultUrl: {
    color: colors.textMuted,
    fontSize: fontSize.xs,
  },
  resultStatus: {
    fontSize: fontSize.xs,
    fontWeight: '600',
    marginTop: 2,
  },
  statusOk: {
    color: '#4ADE80',
  },
  statusWarn: {
    color: '#FBBF24',
  },
  statusErr: {
    color: '#F87171',
  },
  resultDetail: {
    color: colors.textMuted,
    fontSize: 11,
  },
  emptyCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    backgroundColor: colors.surfaceHighlight,
    borderRadius: radius.md,
    padding: spacing.md,
  },
  emptyText: {
    flex: 1,
    color: colors.textSecondary,
    fontSize: fontSize.xs,
  },
  customBox: {
    marginTop: spacing.xs,
    gap: spacing.xs + 2,
  },
  customLabel: {
    color: colors.textSecondary,
    fontSize: fontSize.xs,
    fontWeight: '600',
  },
  customRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
  },
  input: {
    flex: 1,
    height: 42,
    backgroundColor: colors.surfaceHighlight,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    color: colors.text,
    fontSize: fontSize.sm,
  },
  testBtn: {
    height: 42,
    paddingHorizontal: spacing.md,
    borderRadius: radius.md,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: 84,
  },
  testBtnText: {
    color: colors.onAccent,
    fontSize: fontSize.sm,
    fontWeight: '700',
  },
  actions: {
    flexDirection: 'row',
    gap: spacing.sm,
    paddingTop: spacing.xs,
  },
  primaryBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    height: 46,
    borderRadius: radius.pill,
    backgroundColor: colors.accent,
  },
  primaryBtnText: {
    color: colors.onAccent,
    fontSize: fontSize.sm,
    fontWeight: '700',
  },
  secondaryBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    height: 46,
    borderRadius: radius.pill,
    backgroundColor: colors.surfaceHighlight,
  },
  secondaryBtnText: {
    color: colors.text,
    fontSize: fontSize.sm,
    fontWeight: '600',
  },
  disabled: {
    opacity: 0.5,
  },
  pressed: {
    opacity: 0.72,
  },
}));
