/**
 * Compact horizontal source filter chips for Home and Library when multiple
 * sources exist (2+ active servers or server + on-device music/downloads).
 */
import { useEffect, useMemo } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';

import { useT } from '@/i18n';
import { haptic } from '@/lib/haptics';
import { serverProfileKey } from '@/lib/profileIdentity';
import { serverName } from '@/lib/serverLogo';
import { useAuthStore } from '@/store/auth';
import { anyDownloads, useDownloads } from '@/store/downloads';
import { useLibraryMirror } from '@/store/libraryMirror';
import { useSourceFilter } from '@/store/sourceFilter';
import { colors, fontSize, radius, spacing, themed, useTheme } from '@/theme';

function dotColor(state: string | undefined): string {
  switch (state) {
    case 'ok':
      return '#22C55E';
    case 'syncing':
      return '#F59E0B';
    case 'offline':
    case 'error':
      return '#EF4444';
    default:
      return '#6B7280';
  }
}

export function SourceFilterBar({ stylePaddingHorizontal }: { stylePaddingHorizontal?: number }) {
  useTheme();
  const t = useT();
  const auth = useAuthStore((s) => s.auth);
  const offline = useAuthStore((s) => s.offline);
  const profiles = useAuthStore((s) => s.profiles);
  const activeServerKeys = useAuthStore((s) => s.activeServerKeys);
  const hasDownloads = useDownloads(anyDownloads);
  const serverStatus = useLibraryMirror((s) => s.serverStatus);
  const source = useSourceFilter((s) => s.source);
  const setSource = useSourceFilter((s) => s.setSource);

  const activeServers = useMemo(() => {
    const all = useAuthStore.getState().getActiveServerAuths();
    return auth || profiles.length >= 0 || activeServerKeys.length >= 0 ? all : all;
  }, [auth, profiles.length, activeServerKeys.length]);
  const serverKeysKey = activeServers.map((a) => serverProfileKey(a)).join('|');
  const showLocal = offline || hasDownloads;
  const totalSources = activeServers.length + (showLocal ? 1 : 0);

  // Reset filter automatically if the chosen server is turned off or removed.
  useEffect(() => {
    if (source === 'all') return;
    if (source === 'local' && !showLocal) {
      setSource('all');
      return;
    }
    const valid = serverKeysKey ? serverKeysKey.split('|') : [];
    if (source !== 'local' && !valid.includes(source)) {
      setSource('all');
    }
  }, [source, showLocal, serverKeysKey, setSource]);

  // Only show the bar when there is more than one source to filter between.
  if (totalSources <= 1) return null;

  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={styles.row}
      contentContainerStyle={[
        styles.content,
        stylePaddingHorizontal != null ? { paddingHorizontal: stylePaddingHorizontal } : null,
      ]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected: source === 'all' }}
        onPress={() => {
          haptic('light');
          setSource('all');
        }}
        style={[styles.chip, source === 'all' && styles.chipActive]}
      >
        <Text style={[styles.chipText, source === 'all' && styles.chipTextActive]}>
          {t('All sources')}
        </Text>
      </Pressable>

      {activeServers.map((srv) => {
        const key = serverProfileKey(srv);
        const active = source === key;
        const status = serverStatus[key];
        const label = `${serverName(srv.serverType)} · ${srv.username}`;
        return (
          <Pressable
            key={key}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            onPress={() => {
              haptic('light');
              setSource(active ? 'all' : key);
            }}
            style={[styles.chip, active && styles.chipActive]}
          >
            <View
              style={[
                styles.dot,
                { backgroundColor: active ? colors.onAccent : dotColor(status?.state) },
              ]}
            />
            <Text
              style={[styles.chipText, active && styles.chipTextActive]}
              numberOfLines={1}
            >
              {label}
            </Text>
          </Pressable>
        );
      })}

      {showLocal ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ selected: source === 'local' }}
          onPress={() => {
            haptic('light');
            setSource(source === 'local' ? 'all' : 'local');
          }}
          style={[styles.chip, source === 'local' && styles.chipActive]}
        >
          <Text style={[styles.chipText, source === 'local' && styles.chipTextActive]}>
            {t('On this device')}
          </Text>
        </Pressable>
      ) : null}
    </ScrollView>
  );
}

const styles = themed((colors) => ({
  row: {
    flexGrow: 0,
    marginBottom: spacing.sm,
  },
  content: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
    paddingHorizontal: spacing.lg,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 5,
    paddingHorizontal: 12,
    borderRadius: radius.pill,
    backgroundColor: colors.cardHighlight,
    maxWidth: 180,
  },
  chipActive: {
    backgroundColor: colors.accent,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  chipText: {
    color: colors.textSecondary,
    fontSize: fontSize.xs,
    fontWeight: '600',
    flexShrink: 1,
  },
  chipTextActive: {
    color: colors.onAccent,
  },
}));
