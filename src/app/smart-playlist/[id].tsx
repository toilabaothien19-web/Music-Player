/**
 * Smart Playlist detail screen: evaluates rules live on the unified local pool,
 * supports Play / Shuffle / Add to queue / Edit / Delete, and exposes quota-
 * controlled Smart Offline Sync.
 */
import { LinearGradient } from 'expo-linear-gradient';
import { router, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  Switch,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { Song } from '@/api/subsonic';
import { BackButton } from '@/components/BackButton';
import { Dialog } from '@/components/Dialog';
import { EmptyState } from '@/components/EmptyState';
import Icon from '@/components/Icon';
import { SmartPlaylistEditorModal } from '@/components/SmartPlaylistEditorModal';
import { TrackRow } from '@/components/TrackRow';
import { useScreenBottomPadding } from '@/hooks/useScreenBottomPadding';
import { songsLabel, useT } from '@/i18n';
import { haptic } from '@/lib/haptics';
import { serverProfileKey } from '@/lib/profileIdentity';
import { evaluateSmartPlaylist } from '@/lib/smartPlaylistEngine';
import { OFFLINE_QUOTA_PRESETS_MB, useAutoDownloads } from '@/store/autoDownloads';
import { useAuthStore } from '@/store/auth';
import { useLibraryMirror } from '@/store/libraryMirror';
import { usePlayerStore } from '@/store/player';
import { useSettings } from '@/store/settings';
import { collectSmartPlaylistPool, useSmartPlaylists } from '@/store/smartPlaylists';
import { useToast } from '@/store/toast';
import { colors, fontSize, radius, spacing, themed, useTheme } from '@/theme';

function quotaLabel(mb: number, unlimitedText: string): string {
  if (mb <= 0) return unlimitedText;
  if (mb >= 1024) return `${mb / 1024} GB`;
  return `${mb} MB`;
}

export default function SmartPlaylistScreen() {
  useTheme();
  const t = useT();
  const insets = useSafeAreaInsets();
  const bottomPad = useScreenBottomPadding();
  const lang = useSettings((s) => s.language);
  const { id } = useLocalSearchParams<{ id: string }>();

  const playlist = useSmartPlaylists((s) => s.items.find((sp) => sp.id === id));
  const updatePlaylist = useSmartPlaylists((s) => s.update);
  const removePlaylist = useSmartPlaylists((s) => s.remove);
  const setOfflineSync = useSmartPlaylists((s) => s.setOfflineSync);
  const unifiedRevision = useLibraryMirror((s) => s.unifiedRevision);
  const playQueue = usePlayerStore((s) => s.playQueue);
  const queueMany = usePlayerStore((s) => s.queueMany);
  const toast = useToast((s) => s.show);

  const [songPool, setSongPool] = useState<Song[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const loadPool = useCallback(async () => {
    try {
      const pool = await collectSmartPlaylistPool();
      setSongPool(pool);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (unifiedRevision >= 0) void loadPool();
  }, [loadPool, unifiedRevision]);

  const primaryServerKey = useAuthStore((s) =>
    s.auth ? serverProfileKey(s.auth) : undefined,
  );

  const songs = useMemo(() => {
    if (!playlist) return [];
    return evaluateSmartPlaylist(playlist, songPool, { primaryServerKey });
  }, [playlist, songPool, primaryServerKey]);

  const handleSyncNow = async () => {
    if (!playlist || syncing) return;
    setSyncing(true);
    try {
      const res = await useAutoDownloads
        .getState()
        .reconcileSmartPlaylist(playlist, songPool, false);
      toast(
        res.removedCount > 0
          ? t('Synced {count} songs ({removed} removed)', { count: res.targetCount, removed: res.removedCount })
          : t('Synced {count} songs', { count: res.targetCount }),
      );
    } finally {
      setSyncing(false);
    }
  };

  if (!playlist) {
    return (
      <View style={[styles.root, { paddingTop: insets.top }]}>
        <View style={styles.topBar}>
          <BackButton />
        </View>
        <EmptyState
          icon="sparkles-outline"
          title={t('Smart playlist')}
          subtitle={t('This playlist was deleted.')}
        />
      </View>
    );
  }

  const quotaMb = playlist.maxCacheMb ?? 1024;
  const sourceHref = `/smart-playlist/${playlist.id}`;

  const handlePlay = (startAt = 0) => {
    if (songs.length === 0) return;
    haptic('light');
    void playQueue(songs, startAt, playlist.name, sourceHref);
  };

  const handleShuffle = () => {
    if (songs.length === 0) return;
    haptic('light');
    const copy = [...songs];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    void playQueue(copy, 0, playlist.name, sourceHref);
  };

  const handleQueueAll = () => {
    if (songs.length === 0) return;
    haptic('light');
    queueMany(songs, 'end');
    toast(t('Added to queue'));
  };

  return (
    <View style={[styles.root, { paddingTop: insets.top }]}>
      <View style={styles.topBar}>
        <BackButton />
        <View style={styles.topActions}>
          <Pressable
            hitSlop={10}
            accessibilityRole="button"
            accessibilityLabel={t('Edit smart playlist')}
            onPress={() => setEditorOpen(true)}
          >
            <Icon name="create-outline" size={22} color={colors.text} />
          </Pressable>
          <Pressable
            hitSlop={10}
            accessibilityRole="button"
            accessibilityLabel={t('Delete')}
            onPress={() => setConfirmDelete(true)}
          >
            <Icon name="trash-outline" size={22} color={colors.textMuted} />
          </Pressable>
        </View>
      </View>

      <FlatList
        data={songs}
        keyExtractor={(s, idx) => `${s._serverKey ?? ''}:${s.id}:${idx}`}
        contentContainerStyle={{ paddingBottom: bottomPad + spacing.xl }}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            tintColor={colors.accent}
            onRefresh={() => {
              setRefreshing(true);
              void useLibraryMirror.getState().syncAllActiveServers().finally(() => void loadPool());
            }}
          />
        }
        ListHeaderComponent={
          <View style={styles.header}>
            <LinearGradient
              colors={['#6D28D9', '#2563EB']}
              start={{ x: 0, y: 0 }}
              end={{ x: 1, y: 1 }}
              style={styles.cover}
            >
              <Icon name="sparkles" size={52} color="#FFFFFF" />
            </LinearGradient>
            <Text style={styles.title}>{playlist.name}</Text>
            <View style={styles.metaRow}>
              <View style={styles.smartBadge}>
                <Icon name="sparkles" size={12} color={colors.accent} />
                <Text style={styles.smartBadgeText}>{t('Smart')}</Text>
              </View>
              <Text style={styles.metaText}>{songsLabel(songs.length, lang)}</Text>
            </View>

            <View style={styles.buttons}>
              <Pressable style={styles.playBtn} onPress={() => handlePlay(0)}>
                <Icon name="play" size={18} color={colors.onAccent} />
                <Text style={styles.playBtnText}>{t('Play')}</Text>
              </Pressable>
              <Pressable style={styles.secBtn} onPress={handleShuffle}>
                <Icon name="shuffle" size={18} color={colors.text} />
                <Text style={styles.secBtnText}>{t('Shuffle')}</Text>
              </Pressable>
              <Pressable style={styles.secBtn} onPress={handleQueueAll}>
                <Icon name="add" size={18} color={colors.text} />
              </Pressable>
            </View>

            <View style={styles.syncCard}>
              <View style={styles.syncRow}>
                <View style={styles.syncTextCol}>
                  <Text style={styles.syncTitle}>{t('Auto offline sync')}</Text>
                  <Text style={styles.syncSub}>
                    {t('Keep offline within storage limit')}
                  </Text>
                </View>
                <Switch
                  value={!!playlist.autoCache}
                  onValueChange={(on) => {
                    setOfflineSync(playlist.id, on, quotaMb);
                    if (on) {
                      void useAutoDownloads
                        .getState()
                        .reconcileSmartPlaylist({ ...playlist, autoCache: true, maxCacheMb: quotaMb }, songPool, false);
                    }
                  }}
                />
              </View>

              {playlist.autoCache ? (
                <>
                  <View style={styles.quotaRow}>
                    {OFFLINE_QUOTA_PRESETS_MB.map((mb) => {
                      const active = quotaMb === mb;
                      return (
                        <Pressable
                          key={mb}
                          style={[styles.quotaChip, active && styles.quotaChipActive]}
                          onPress={() => {
                            setOfflineSync(playlist.id, true, mb);
                            useAutoDownloads.getState().setQuota(playlist.id, mb);
                          }}
                        >
                          <Text style={[styles.quotaText, active && styles.quotaTextActive]}>
                            {quotaLabel(mb, t('Unlimited'))}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                  <Pressable
                    style={styles.syncNowBtn}
                    onPress={() => void handleSyncNow()}
                    disabled={syncing}
                  >
                    {syncing ? (
                      <ActivityIndicator size="small" color={colors.accent} />
                    ) : (
                      <Icon name="cloud-download-outline" size={16} color={colors.accent} />
                    )}
                    <Text style={styles.syncNowText}>{t('Sync now')}</Text>
                  </Pressable>
                </>
              ) : null}
            </View>
          </View>
        }
        renderItem={({ item, index }) => (
          <TrackRow
            song={item}
            onPress={() => handlePlay(index)}
          />
        )}
        ListEmptyComponent={
          loading ? (
            <ActivityIndicator style={{ marginTop: spacing.xl }} color={colors.accent} />
          ) : (
            <EmptyState
              icon="musical-notes-outline"
              title={t('No matching songs')}
              subtitle={t('Try adjusting the rules or refreshing your library.')}
              action={{ label: t('Edit smart playlist'), onPress: () => setEditorOpen(true) }}
            />
          )
        }
      />

      <SmartPlaylistEditorModal
        visible={editorOpen}
        initial={playlist}
        songPool={songPool}
        onClose={() => setEditorOpen(false)}
        onSave={(draft) => updatePlaylist(playlist.id, draft)}
      />

      <Dialog
        visible={confirmDelete}
        title={t('Delete smart playlist?')}
        message={t('Your songs and downloads will not be deleted.')}
        confirmLabel={t('Delete')}
        destructive
        onCancel={() => setConfirmDelete(false)}
        onConfirm={() => {
          setConfirmDelete(false);
          useAutoDownloads.getState().forget(playlist.id);
          removePlaylist(playlist.id);
          router.back();
        }}
      />
    </View>
  );
}

const styles = themed((colors) => ({
  root: { flex: 1, backgroundColor: colors.page },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  topActions: { flexDirection: 'row', alignItems: 'center', gap: spacing.lg },
  header: { alignItems: 'center', paddingHorizontal: spacing.lg, paddingBottom: spacing.lg },
  cover: {
    width: 156,
    height: 156,
    borderRadius: radius.lg,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: spacing.md,
  },
  title: { color: colors.text, fontSize: fontSize.xxl, fontWeight: '700', textAlign: 'center' },
  metaRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, marginTop: spacing.xs },
  smartBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: radius.pill,
    backgroundColor: colors.accent + '22',
  },
  smartBadgeText: { color: colors.accent, fontSize: fontSize.xs, fontWeight: '700' },
  metaText: { color: colors.textSecondary, fontSize: fontSize.sm },
  buttons: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, marginTop: spacing.lg },
  playBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.sm + 2,
    borderRadius: radius.pill,
    backgroundColor: colors.accent,
  },
  playBtnText: { color: colors.onAccent, fontSize: fontSize.md, fontWeight: '700' },
  secBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm + 2,
    borderRadius: radius.pill,
    backgroundColor: colors.cardHighlight,
  },
  secBtnText: { color: colors.text, fontSize: fontSize.md, fontWeight: '600' },
  syncCard: {
    width: '100%',
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    padding: spacing.md,
    marginTop: spacing.lg,
    gap: spacing.sm,
  },
  syncRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.md },
  syncTextCol: { flex: 1 },
  syncTitle: { color: colors.text, fontSize: fontSize.md, fontWeight: '600' },
  syncSub: { color: colors.textSecondary, fontSize: fontSize.xs, marginTop: 2 },
  quotaRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs + 2 },
  quotaChip: { paddingVertical: 5, paddingHorizontal: 10, borderRadius: radius.pill, backgroundColor: colors.cardHighlight },
  quotaChipActive: { backgroundColor: colors.accent },
  quotaText: { color: colors.textSecondary, fontSize: fontSize.xs, fontWeight: '600' },
  quotaTextActive: { color: colors.onAccent },
  syncNowBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 6,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
    borderRadius: radius.pill,
    backgroundColor: colors.accent + '1A',
  },
  syncNowText: { color: colors.accent, fontSize: fontSize.xs, fontWeight: '700' },
}));
