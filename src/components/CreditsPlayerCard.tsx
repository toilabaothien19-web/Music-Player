/**
 * Spotify-style Credits card rendered below About the artist on Now Playing.
 * Built solely from real track metadata (`artists`, `albumArtists`,
 * `contributors`). Renders nothing when the track carries no credit entries.
 */
import { Pressable, Text, View } from 'react-native';

import { COVER, coverArtUrl, type Song } from '@/api/data';
import { Cover } from '@/components/Cover';
import Icon from '@/components/Icon';
import { useT } from '@/i18n';
import { artistTargets } from '@/lib/artistNav';
import { pushOrReplace } from '@/lib/pushOrReplace';
import { colors, fontSize, radius, spacing, themed, useTheme } from '@/theme';

export interface CreditEntry {
  key: string;
  id?: string;
  name: string;
  role: string;
}

function formatRole(raw: string): string {
  const cleaned = raw.trim();
  if (!cleaned) return '';
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

export function buildSongCredits(song: Song | null): CreditEntry[] {
  if (!song) return [];
  const entries: CreditEntry[] = [];
  const seen = new Set<string>();

  const pushUnique = (id: string | undefined, name: string | undefined, role: string) => {
    const trimmed = name?.trim();
    if (!trimmed) return;
    const dedupKey = `${trimmed.toLowerCase()}::${role.toLowerCase()}`;
    if (seen.has(dedupKey)) return;
    seen.add(dedupKey);
    entries.push({
      key: `${id ?? trimmed}:${entries.length}`,
      id: id || undefined,
      name: trimmed,
      role,
    });
  };

  for (const artist of artistTargets(song)) {
    pushUnique(artist.id, artist.name, 'Main artist');
  }
  for (const artist of song.albumArtists ?? []) {
    const alreadyMain = entries.some((e) => e.name.toLowerCase() === artist.name.trim().toLowerCase());
    if (!alreadyMain) {
      pushUnique(artist.id, artist.name, 'Album artist');
    }
  }
  for (const c of song.contributors ?? []) {
    pushUnique(c.artist?.id, c.artist?.name, formatRole(c.subRole || c.role));
  }

  return entries;
}

export function hasSongCredits(song: Song | null): boolean {
  return buildSongCredits(song).length > 0;
}

export function CreditsPlayerCard({ song }: { song: Song }) {
  useTheme();
  const t = useT();
  const entries = buildSongCredits(song);
  if (entries.length === 0) return null;

  const translateRole = (role: string) => {
    if (role === 'Main artist') return t('Main artist');
    if (role === 'Album artist') return t('Album artist');
    return role;
  };

  return (
    <View style={styles.card}>
      <Text style={styles.title}>{t('Credits')}</Text>
      <View style={styles.list}>
        {entries.map((item) => {
          const avatarUri = item.id ? coverArtUrl(item.id, COVER.thumb) : undefined;
          const rowContent = (
            <>
              {avatarUri ? (
                <Cover uri={avatarUri} size={40} rounded />
              ) : (
                <View style={styles.initial}>
                  <Text style={styles.initialText}>
                    {item.name.charAt(0).toUpperCase()}
                  </Text>
                </View>
              )}
              <View style={styles.info}>
                <Text style={styles.name} numberOfLines={1}>
                  {item.name}
                </Text>
                {item.role ? (
                  <Text style={styles.role} numberOfLines={1}>
                    {translateRole(item.role)}
                  </Text>
                ) : null}
              </View>
              {item.id ? (
                <Icon name="chevron-forward" size={18} color={colors.textMuted} />
              ) : null}
            </>
          );

          if (item.id) {
            return (
              <Pressable
                key={item.key}
                accessibilityRole="button"
                style={({ pressed }) => [styles.row, pressed && styles.pressed]}
                onPress={() => pushOrReplace(`/artist/${item.id}`, 'player')}
              >
                {rowContent}
              </Pressable>
            );
          }

          return (
            <View key={item.key} style={styles.row}>
              {rowContent}
            </View>
          );
        })}
      </View>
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
  title: {
    color: colors.text,
    fontSize: fontSize.md,
    fontWeight: '700',
    marginBottom: spacing.md,
  },
  list: {
    gap: spacing.md,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  initial: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: colors.surfaceHighlight,
    alignItems: 'center',
    justifyContent: 'center',
  },
  initialText: {
    color: colors.text,
    fontSize: fontSize.md,
    fontWeight: '700',
  },
  info: {
    flex: 1,
    gap: 2,
  },
  name: {
    color: colors.text,
    fontSize: fontSize.md,
    fontWeight: '600',
  },
  role: {
    color: colors.textSecondary,
    fontSize: fontSize.xs,
  },
  pressed: {
    opacity: 0.7,
  },
}));
