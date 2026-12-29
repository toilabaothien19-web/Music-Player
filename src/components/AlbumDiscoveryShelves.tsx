/**
 * Three discovery shelves rendered below "More from <artist>" on album detail:
 *   1. Similar albums (multi-signal scoring across Unified Local DB + genre fallback)
 *   2. Similar artists (server similarArtists + playlist/favorites co-occurrence + fuzzy genre)
 *   3. Discover more (random albums by other artists, deduplicated against earlier shelves)
 *
 * Uses horizontal FlatLists with `removeClippedSubviews={false}` so Android
 * Glide/expo-image never drops artwork bitmaps into black tiles while scrolling.
 */
import { useQuery } from '@tanstack/react-query';
import { FlatList, Text, View } from 'react-native';

import {
  getAlbumList,
  getAlbumsByGenre,
  getArtistInfo,
  type Album,
  type Artist,
  type Song,
} from '@/api/data';
import { AlbumCard } from '@/components/AlbumCard';
import { ArtistCard } from '@/components/ArtistCard';
import { useT } from '@/i18n';
import {
  artistKeyOf,
  buildCoOccurrenceMap,
  genresOfAlbum,
  genresOfSong,
  scoreCandidateAlbums,
  scoreRelatedArtists,
  type MultiSignalContext,
} from '@/lib/similarity';
import { useAuthStore } from '@/store/auth';
import { useLibraryMirror } from '@/store/libraryMirror';
import { usePlayHistory } from '@/store/playHistory';
import { useSourceFilter } from '@/store/sourceFilter';
import { fontSize, spacing, themed, tracking } from '@/theme';

interface Props {
  album: Album;
  songs: Song[];
}

interface DiscoveryData {
  similarAlbums: Album[];
  similarArtists: Artist[];
  discoverMore: Album[];
}

function shuffled<T>(arr: T[]): T[] {
  const out = arr.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export function AlbumDiscoveryShelves({ album, songs }: Props) {
  const t = useT();
  const canFetch = useAuthStore((s) => !!s.auth || s.offline);
  const offline = useAuthStore((s) => s.offline);
  const source = useSourceFilter((s) => s.source);

  const primaryGenre =
    album.genre?.split(/[;,/|]+/)[0]?.trim() ||
    songs.find((s) => s.genre)?.genre?.split(/[;,/|]+/)[0]?.trim() ||
    '';

  const { data } = useQuery<DiscoveryData>({
    queryKey: ['albumDiscovery', album.id, album.artistId ?? '', source],
    enabled: canFetch && !!album.id,
    staleTime: 5 * 60_000,
    queryFn: async () => {
      const mirror = useLibraryMirror.getState();
      const [
        unifiedAlbums,
        unifiedArtists,
        unifiedSongs,
        playlistIdsMap,
        artistInfoRes,
        genreAlbumsRes,
        randomAlbumsRes,
      ] = await Promise.all([
        mirror.getUnifiedAlbums(source).catch(() => [] as Album[]),
        mirror.getUnifiedArtists(source).catch(() => [] as Artist[]),
        mirror.getUnifiedSongs(source).catch(() => [] as Song[]),
        mirror.playlistSongIds().catch(() => new Map<string, string[]>()),
        !offline && album.artistId
          ? getArtistInfo(album.artistId).catch(() => null)
          : Promise.resolve(null),
        !offline && primaryGenre
          ? getAlbumsByGenre(primaryGenre, 30).catch(() => [] as Album[])
          : Promise.resolve([] as Album[]),
        !offline
          ? getAlbumList('random', 40).catch(() => [] as Album[])
          : Promise.resolve([] as Album[]),
      ]);

      const seedArtistKey = artistKeyOf({ artistId: album.artistId, artist: album.artist });
      const songById = new Map<string, Song>();
      for (const s of unifiedSongs) {
        if (s.id) songById.set(s.id, s);
      }
      const playlistSongLists: Song[][] = [];
      for (const ids of playlistIdsMap.values()) {
        const list: Song[] = [];
        for (const id of ids) {
          const s = songById.get(id);
          if (s) list.push(s);
        }
        if (list.length > 0) playlistSongLists.push(list);
      }
      const starredSongs = unifiedSongs.filter((s) => !!s.starred);
      const coOccurringArtistScores = buildCoOccurrenceMap(
        seedArtistKey,
        playlistSongLists,
        starredSongs,
      );

      const recentArtistKeys = new Set<string>();
      for (const entry of usePlayHistory.getState().entries.slice(0, 40)) {
        const k = artistKeyOf(entry.song);
        if (k && k !== seedArtistKey) recentArtistKeys.add(k);
      }

      const seedGenres = [
        ...new Set([
          ...genresOfAlbum(album),
          ...songs.flatMap((s) => genresOfSong(s)),
        ]),
      ];
      const serverSimilarArtists = artistInfoRes?.similarArtists ?? [];

      const ctx: MultiSignalContext = {
        seedArtistId: album.artistId,
        seedArtistName: album.artist,
        seedGenres,
        seedYear: album.year,
        similarArtistIds: new Set(serverSimilarArtists.map((a) => a.id)),
        similarArtistNames: new Set(
          serverSimilarArtists.map((a) => a.name.trim().toLowerCase()),
        ),
        coOccurringArtistScores,
        recentArtistKeys,
      };

      // Deduplicated candidate album pool across Unified DB + genre + random server calls.
      const albumPoolMap = new Map<string, Album>();
      for (const a of [...unifiedAlbums, ...genreAlbumsRes, ...randomAlbumsRes]) {
        if (a?.id && !albumPoolMap.has(a.id)) albumPoolMap.set(a.id, a);
      }
      const albumPool = [...albumPoolMap.values()];

      // Shelf 1: Similar albums (10–15 albums by OTHER artists).
      const excludeAlbumIds = new Set<string>([album.id]);
      const similarAlbums = scoreCandidateAlbums(
        albumPool,
        ctx,
        excludeAlbumIds,
        seedArtistKey,
        14,
      );

      // Shelf 2: Similar artists (server similarArtists + co-occurrence + fuzzy genre).
      const artistPoolMap = new Map<string, Artist>();
      for (const a of [...serverSimilarArtists, ...unifiedArtists]) {
        if (a?.id && a.name && !artistPoolMap.has(a.id)) artistPoolMap.set(a.id, a);
      }
      const similarArtists = scoreRelatedArtists(
        [...artistPoolMap.values()],
        ctx,
        seedArtistKey,
        [...unifiedSongs, ...unifiedAlbums],
        12,
      );

      // Shelf 3: Discover more (10–12 random albums by other artists, deduplicated).
      const discoverExclude = new Set<string>([
        album.id,
        ...similarAlbums.map((a) => a.id),
      ]);
      const discoverCandidates = shuffled([
        ...randomAlbumsRes,
        ...unifiedAlbums,
      ]).filter((a) => {
        if (!a?.id || discoverExclude.has(a.id)) return false;
        const aKey = artistKeyOf(a);
        if (seedArtistKey && aKey === seedArtistKey) return false;
        if (album.artistId && a.artistId === album.artistId) return false;
        return true;
      });
      const discoverMore: Album[] = [];
      const discoverSeen = new Set<string>();
      const discoverPerArtist = new Map<string, number>();
      for (const a of discoverCandidates) {
        if (discoverMore.length >= 12) break;
        if (discoverSeen.has(a.id)) continue;
        const aKey = artistKeyOf(a);
        if (aKey) {
          const cnt = discoverPerArtist.get(aKey) ?? 0;
          if (cnt >= 1) continue;
          discoverPerArtist.set(aKey, cnt + 1);
        }
        discoverSeen.add(a.id);
        discoverMore.push(a);
      }

      return { similarAlbums, similarArtists, discoverMore };
    },
  });

  if (!data) return null;

  return (
    <>
      {data.similarAlbums.length > 0 ? (
        <View style={styles.section}>
          <Text style={styles.title} numberOfLines={1}>
            {t('Similar albums')}
          </Text>
          <FlatList
            data={data.similarAlbums}
            keyExtractor={(item) => `sim-${item._serverKey ?? ''}-${item.id}`}
            horizontal
            showsHorizontalScrollIndicator={false}
            removeClippedSubviews={false}
            contentContainerStyle={styles.row}
            renderItem={({ item }) => <AlbumCard album={item} width={140} />}
          />
        </View>
      ) : null}

      {data.similarArtists.length > 0 ? (
        <View style={styles.section}>
          <Text style={styles.title} numberOfLines={1}>
            {t('Similar artists')}
          </Text>
          <FlatList
            data={data.similarArtists}
            keyExtractor={(item) => `art-${item.id}`}
            horizontal
            showsHorizontalScrollIndicator={false}
            removeClippedSubviews={false}
            contentContainerStyle={styles.row}
            renderItem={({ item }) => <ArtistCard artist={item} width={112} />}
          />
        </View>
      ) : null}

      {data.discoverMore.length > 0 ? (
        <View style={styles.section}>
          <Text style={styles.title} numberOfLines={1}>
            {t('Discover more')}
          </Text>
          <FlatList
            data={data.discoverMore}
            keyExtractor={(item) => `disc-${item._serverKey ?? ''}-${item.id}`}
            horizontal
            showsHorizontalScrollIndicator={false}
            removeClippedSubviews={false}
            contentContainerStyle={styles.row}
            renderItem={({ item }) => <AlbumCard album={item} width={140} />}
          />
        </View>
      ) : null}
    </>
  );
}

const styles = themed((colors) => ({
  section: { marginTop: spacing.xl, marginHorizontal: -spacing.lg },
  title: {
    color: colors.text,
    fontSize: fontSize.lg,
    letterSpacing: tracking.heading,
    fontWeight: '500',
    paddingHorizontal: spacing.lg,
    marginBottom: spacing.md,
  },
  row: { gap: spacing.md, paddingHorizontal: spacing.lg },
}));
