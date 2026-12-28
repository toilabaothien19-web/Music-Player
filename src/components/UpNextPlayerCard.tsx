/**
 * Spotify-style Up next card rendered below Credits on the Now Playing scroll
 * feed. Shows the next track in the queue with a quick link to the full queue.
 */
import { Pressable, Text, View } from 'react-native';

import { COVER, songCoverUrl, type Song } from '@/api/data';
import { Cover } from '@/components/Cover';
import Icon from '@/components/Icon';
import { useT } from '@/i18n';
import { pushOnce } from '@/lib/pushOnce';
import { stationOf } from '@/lib/stationLook';
import { colors, fontSize, radius, spacing, themed, useTheme } from '@/theme';

export function UpNextPlayerCard({
  nextSong,
  onPlayNext,
}: {
  nextSong: Song | null;
  onPlayNext: () => void;
}) {
  useTheme();
  const t = useT();
  if (!nextSong) return null;

  const cover = songCoverUrl(nextSong, COVER.thumb);

  return (
    <View style={styles.card}>
      <View style={styles.header}>
        <Text style={styles.title}>{t('Up next')}</Text>
        <Pressable
          hitSlop={8}
          accessibilityRole="button"
          style={({ pressed }) => (pressed ? styles.pressed : undefined)}
          onPress={() => pushOnce('/queue')}
        >
          <Text style={styles.openQueue}>{t('Open queue')}</Text>
        </Pressable>
      </View>

      <Pressable
        accessibilityRole="button"
        style={({ pressed }) => [styles.row, pressed && styles.pressed]}
        onPress={onPlayNext}
      >
        <Cover uri={cover} size={48} station={stationOf(nextSong)} />
        <View style={styles.info}>
          <Text style={styles.songTitle} numberOfLines={1}>
            {nextSong.title}
          </Text>
          {nextSong.artist ? (
            <Text style={styles.songArtist} numberOfLines={1}>
              {nextSong.artist}
            </Text>
          ) : null}
        </View>
        <Icon name="play-skip-forward" size={20} color={colors.textSecondary} />
      </Pressable>
    </View>
  );
}

const styles = themed((colors) => ({
  card: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    marginTop: spacing.lg,
    marginHorizontal: spacing.lg,
    padding: spacing.lg,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: spacing.md,
  },
  title: {
    color: colors.text,
    fontSize: fontSize.md,
    fontWeight: '700',
  },
  openQueue: {
    color: colors.accent,
    fontSize: fontSize.sm,
    fontWeight: '600',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  info: {
    flex: 1,
    gap: 2,
  },
  songTitle: {
    color: colors.text,
    fontSize: fontSize.md,
    fontWeight: '600',
  },
  songArtist: {
    color: colors.textSecondary,
    fontSize: fontSize.sm,
  },
  pressed: {
    opacity: 0.72,
  },
}));
