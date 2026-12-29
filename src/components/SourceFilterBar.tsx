/**
 * Compact horizontal source filter chips for Home, Library, and Search when
 * multiple sources exist (2+ active servers or server + on-device music).
 */
import { useEffect, useRef } from 'react';
import { ScrollView, View } from 'react-native';
import { useShallow } from 'zustand/react/shallow';

import { FilterChip, useReduceMotion } from '@/components/FilterMotion';
import { useT } from '@/i18n';
import { haptic } from '@/lib/haptics';
import { canonicalServerKey, serverProfileKey } from '@/lib/profileIdentity';
import { serverName } from '@/lib/serverLogo';
import { useAuthStore } from '@/store/auth';
import { anyDownloads, useDownloads } from '@/store/downloads';
import { useLibraryMirror } from '@/store/libraryMirror';
import { useSourceFilter } from '@/store/sourceFilter';
import { colors, spacing, themed, useTheme } from '@/theme';

/** Joining keys with `|` is wrong: a key is already `url|username`. */
const KEY_SEP = '\u0001';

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
  const reduce = useReduceMotion();
  const offline = useAuthStore((s) => s.offline);
  const hasDownloads = useDownloads(anyDownloads);
  const serverStatus = useLibraryMirror((s) => s.serverStatus);
  const source = useSourceFilter((s) => s.source);
  const setSource = useSourceFilter((s) => s.setSource);
  const scrollRef = useRef<ScrollView>(null);
  const chipX = useRef<Record<string, number>>({});

  const activeServers = useAuthStore(useShallow((s) => s.getActiveServerAuths()));
  const sourceKey = canonicalServerKey(source);
  const activeKeys = activeServers.map((a) => serverProfileKey(a));
  const activeKeysId = activeKeys.join(KEY_SEP);
  const includeLocal = useAuthStore((s) => s.includeLocalSource);
  const showLocal = (offline || hasDownloads) && includeLocal !== false;
  const totalSources = activeServers.length + (showLocal ? 1 : 0);

  // Drop a filter whose server was turned off. Compare the whole key: splitting
  // on `|` turned `https://host|user` into two fragments and reset every tap
  // back to All sources.
  useEffect(() => {
    if (sourceKey === 'all') return;
    if (sourceKey === 'local') {
      if (!showLocal) setSource('all');
      return;
    }
    const valid = activeKeysId ? activeKeysId.split(KEY_SEP) : [];
    if (!valid.some((k) => canonicalServerKey(k) === sourceKey)) setSource('all');
  }, [sourceKey, showLocal, activeKeysId, setSource]);

  useEffect(() => {
    const x = chipX.current[source];
    if (x == null) return;
    scrollRef.current?.scrollTo({ x: Math.max(0, x - spacing.lg), animated: !reduce });
  }, [source, reduce, activeKeysId, showLocal]);

  if (totalSources <= 1) return null;

  return (
    <ScrollView
      ref={scrollRef}
      horizontal
      nestedScrollEnabled
      keyboardShouldPersistTaps="handled"
      showsHorizontalScrollIndicator={false}
      style={styles.row}
      pointerEvents="auto"
      contentContainerStyle={[
        styles.content,
        stylePaddingHorizontal != null ? { paddingHorizontal: stylePaddingHorizontal } : null,
      ]}
    >
      <FilterChip
        label={t('All sources')}
        active={sourceKey === 'all'}
        size="sm"
        idleTextColor={colors.textSecondary}
        onLayoutX={(x) => {
          chipX.current.all = x;
        }}
        onPress={() => {
          haptic('light');
          setSource('all');
        }}
      />

      {activeServers.map((srv) => {
        const key = serverProfileKey(srv);
        const active = sourceKey === key;
        const status = serverStatus[key];
        const label = `${serverName(srv.serverType)} · ${srv.username}`;
        return (
          <FilterChip
            key={key}
            label={label}
            active={active}
            size="sm"
            maxWidth={180}
            idleTextColor={colors.textSecondary}
            onLayoutX={(x) => {
              chipX.current[key] = x;
            }}
            leading={
              <View
                style={[
                  styles.dot,
                  { backgroundColor: active ? colors.onAccent : dotColor(status?.state) },
                ]}
              />
            }
            onPress={() => {
              haptic('light');
              setSource(active ? 'all' : key);
            }}
          />
        );
      })}

      {showLocal ? (
        <FilterChip
          label={t('On this device')}
          active={sourceKey === 'local'}
          size="sm"
          idleTextColor={colors.textSecondary}
          onLayoutX={(x) => {
            chipX.current.local = x;
          }}
          onPress={() => {
            haptic('light');
            setSource(sourceKey === 'local' ? 'all' : 'local');
          }}
        />
      ) : null}
    </ScrollView>
  );
}

const styles = themed(() => ({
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
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
}));
