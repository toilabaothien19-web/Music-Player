/**
 * Pure Multi-Signal Similarity & Diverse Mix engine (zero RN/Expo/Zustand imports
 * so Node's native test runner executes it directly).
 *
 * Ranks candidate songs, albums, and related artists across 5 priority tiers:
 *   1. Server Similar Artists / InstantMix results
 *   2. Co-occurrence in user playlists and Favorites
 *   3. Fuzzy normalized genre/tag overlap (e.g. "J-Pop" ≈ "jpop", "Electronic / Synthpop")
 *   4. Release year proximity (±5 years) & recent play history affinity
 *   5. Multi-artist discovery filler baseline
 *
 * Mix assembly enforces strict artist diversity:
 *   - Seed artist capped at <= 25–30% (max 6 of 30 when other artists exist)
 *   - >= 70% from diverse other artists
 *   - Non-seed artists capped at 2–3 tracks each
 *   - Never 2 consecutive tracks by the same artist (unless library has only 1 artist)
 */

export interface GenreLike {
  name: string;
}

export interface SongLike {
  id: string;
  artistId?: string;
  artist?: string;
  albumId?: string;
  genre?: string;
  genres?: GenreLike[];
  year?: number;
  url?: string;
  artists?: { id?: string; name: string }[];
  albumArtists?: { id?: string; name: string }[];
  starred?: string;
}

export interface AlbumLike {
  id: string;
  artistId?: string;
  artist?: string;
  genre?: string;
  genres?: GenreLike[];
  year?: number;
}

export interface ArtistLike {
  id: string;
  name: string;
  coverArt?: string;
}

export interface MultiSignalContext {
  seedArtistId?: string;
  seedArtistName?: string;
  seedGenres?: string[];
  seedYear?: number;
  similarArtistIds?: Set<string>;
  similarArtistNames?: Set<string>;
  serverSimilarSongIds?: Set<string>;
  /** Artist keys co-occurring in user's playlists or favorites alongside the seed artist. */
  coOccurringArtistScores?: Map<string, number>;
  /** Recently played artist keys (light affinity boost). */
  recentArtistKeys?: Set<string>;
}

/** Normalizes a genre tag: strips diacritics, lowercases, removes separators/spaces. */
export function normalizeGenreToken(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[-_\s/\\.,;|]+/g, '')
    .trim();
}

/** Splits compound genre strings (";", ",", "/", "|") and normalizes every token. */
export function splitGenres(raw?: string | null): string[] {
  if (!raw) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(/[;,/|]+/)) {
    const token = normalizeGenreToken(part);
    if (token && !seen.has(token)) {
      seen.add(token);
      out.push(token);
    }
  }
  return out;
}

/** Extracts normalized fuzzy genre tokens from a song. */
export function genresOfSong(song: Pick<SongLike, 'genre' | 'genres'>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw?: string | null) => {
    for (const token of splitGenres(raw)) {
      if (!seen.has(token)) {
        seen.add(token);
        out.push(token);
      }
    }
  };
  if (song.genres?.length) {
    for (const g of song.genres) add(g.name);
  }
  if (song.genre) add(song.genre);
  return out;
}

/** Extracts normalized fuzzy genre tokens from an album. */
export function genresOfAlbum(album: Pick<AlbumLike, 'genre' | 'genres'>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw?: string | null) => {
    for (const token of splitGenres(raw)) {
      if (!seen.has(token)) {
        seen.add(token);
        out.push(token);
      }
    }
  };
  if (album.genres?.length) {
    for (const g of album.genres) add(g.name);
  }
  if (album.genre) add(album.genre);
  return out;
}

/** Normalized cross-server artist grouping key (name first, falling back to id). */
export function artistKeyOf(item: { artistId?: string; artist?: string; name?: string }): string {
  const name = (item.artist ?? item.name ?? '').trim().toLowerCase();
  if (name) return name;
  return (item.artistId ?? '').trim().toLowerCase();
}

/** Checks whether a song belongs to the seed artist (including collaborations). */
export function isBySeedArtist(
  song: SongLike,
  seedArtistId?: string,
  seedArtistName?: string,
): boolean {
  const nameLower = seedArtistName?.trim().toLowerCase() ?? '';
  if (seedArtistId && song.artistId === seedArtistId) return true;
  if (nameLower && song.artist?.trim().toLowerCase() === nameLower) return true;
  if (
    song.artists?.some(
      (a) =>
        (seedArtistId && a.id === seedArtistId) ||
        (nameLower && a.name.trim().toLowerCase() === nameLower),
    )
  ) {
    return true;
  }
  if (seedArtistId && song.albumArtists?.some((a) => a.id === seedArtistId)) return true;
  if (
    nameLower &&
    song.albumArtists?.some((a) => a.name.trim().toLowerCase() === nameLower)
  ) {
    return true;
  }
  return false;
}

/**
 * Builds artist co-occurrence scores from playlists and starred/favorited songs.
 * Every playlist containing the seed artist boosts all other artists in that playlist (+2.0).
 * When the seed artist is in Favorites, other favorited artists get a boost (+1.5).
 */
export function buildCoOccurrenceMap(
  seedArtistKey: string,
  playlistSongLists: SongLike[][],
  starredSongs: SongLike[],
): Map<string, number> {
  const scores = new Map<string, number>();
  const target = seedArtistKey.trim().toLowerCase();
  if (!target) return scores;

  for (const list of playlistSongLists) {
    if (!list.length) continue;
    const hasSeed = list.some((s) => artistKeyOf(s) === target);
    if (!hasSeed) continue;
    const seenInPlaylist = new Set<string>();
    for (const s of list) {
      const key = artistKeyOf(s);
      if (!key || key === target || seenInPlaylist.has(key)) continue;
      seenInPlaylist.add(key);
      scores.set(key, (scores.get(key) ?? 0) + 2.0);
    }
  }

  if (starredSongs.some((s) => artistKeyOf(s) === target)) {
    const seenStarred = new Set<string>();
    for (const s of starredSongs) {
      const key = artistKeyOf(s);
      if (!key || key === target || seenStarred.has(key)) continue;
      seenStarred.add(key);
      scores.set(key, (scores.get(key) ?? 0) + 1.5);
    }
  }

  return scores;
}

function genreOverlapScore(candidateGenres: string[], seedGenres: string[]): number {
  if (!candidateGenres.length || !seedGenres.length) return 0;
  let score = 0;
  const seedSet = new Set(seedGenres);
  for (const cg of candidateGenres) {
    if (seedSet.has(cg)) {
      score += 40;
      continue;
    }
    if (cg.length >= 3 && seedGenres.some((sg) => sg.length >= 3 && (sg.includes(cg) || cg.includes(sg)))) {
      score += 18;
    }
  }
  return Math.min(65, score);
}

function artistIsSimilar(
  item: { artistId?: string; artist?: string; name?: string },
  ctx: MultiSignalContext,
): boolean {
  if (item.artistId && ctx.similarArtistIds?.has(item.artistId)) return true;
  const key = artistKeyOf(item);
  if (key && ctx.similarArtistNames?.has(key)) return true;
  return false;
}

/**
 * Scores a candidate song across the 5 Multi-Signal tiers:
 *   1. Similar artists / server InstantMix (+100)
 *   2. Playlist & Favorites co-occurrence (+55..+80)
 *   3. Fuzzy normalized genre/tag overlap (+18..+65)
 *   4. Release year ±5 (+14) & recent play history (+10)
 *   5. Discovery filler baseline (+1)
 */
export function scoreCandidateSong(song: SongLike, ctx: MultiSignalContext): number {
  let score = 1; // Tier 5 discovery baseline

  // Tier 1: Server Similar Artists / InstantMix
  if (
    (ctx.serverSimilarSongIds?.has(song.id) ?? false) ||
    artistIsSimilar(song, ctx)
  ) {
    score += 100;
  }

  // Tier 2: Co-occurrence in user playlists & Favorites
  const aKey = artistKeyOf(song);
  if (aKey && ctx.coOccurringArtistScores) {
    const co = ctx.coOccurringArtistScores.get(aKey) ?? 0;
    if (co > 0) {
      score += 55 + Math.min(25, co * 8);
    }
  }

  // Tier 3: Fuzzy Genre/Tag matching
  if (ctx.seedGenres?.length) {
    score += genreOverlapScore(genresOfSong(song), ctx.seedGenres);
  }

  // Tier 4: Year proximity (±5 years) & recent history
  if (
    typeof ctx.seedYear === 'number' &&
    ctx.seedYear > 1900 &&
    typeof song.year === 'number' &&
    song.year > 1900 &&
    Math.abs(song.year - ctx.seedYear) <= 5
  ) {
    score += 14;
  }
  if (aKey && ctx.recentArtistKeys?.has(aKey)) {
    score += 10;
  }

  return score;
}

export interface DiverseMixOptions<T extends SongLike> {
  seedArtistId?: string;
  seedArtistName?: string;
  opener?: T;
  targetCount?: number;
  maxSeedRatio?: number;
  maxPerOtherArtist?: number;
  /** Artist key of the track immediately preceding this batch (e.g. queue tail). */
  prevArtistKey?: string;
  rng?: () => number;
}

/**
 * Assembles a diverse multi-artist mix respecting:
 *   - Seed artist cap (`maxSeedRatio`, default 0.25 -> max 6 of 30)
 *   - Non-seed artist cap (`maxPerOtherArtist`, default 3)
 *   - No 2 consecutive tracks by the same artist (only relaxed if 1 artist remains)
 */
export function buildDiverseMix<T extends SongLike>(
  candidates: { song: T; score: number }[],
  opts: DiverseMixOptions<T> = {},
): T[] {
  const targetCount = opts.targetCount ?? 30;
  const maxSeedRatio = opts.maxSeedRatio ?? 0.25;
  const baseSeedCap = Math.max(1, Math.min(6, Math.floor(targetCount * maxSeedRatio)));
  const maxPerOther = opts.maxPerOtherArtist ?? 3;
  const rng = opts.rng ?? Math.random;

  const picked: T[] = [];
  const seenIds = new Set<string>();
  const perArtistCount = new Map<string, number>();
  let seedCount = 0;

  let lastArtistKey = opts.prevArtistKey?.trim().toLowerCase() ?? '';

  if (opts.opener?.id && !opts.opener.url) {
    picked.push(opts.opener);
    seenIds.add(opts.opener.id);
    const openerKey = artistKeyOf(opts.opener);
    if (openerKey) {
      perArtistCount.set(openerKey, 1);
      lastArtistKey = openerKey;
    }
    if (isBySeedArtist(opts.opener, opts.seedArtistId, opts.seedArtistName)) {
      seedCount = 1;
    }
  }

  // Deduplicate and apply mild tie-breaking jitter so refreshes vary organically.
  const ranked: { song: T; sortScore: number; artistKey: string; isSeed: boolean }[] = [];
  const candidateSeen = new Set<string>(seenIds);
  for (const entry of candidates) {
    const s = entry.song;
    if (!s?.id || s.url || candidateSeen.has(s.id)) continue;
    candidateSeen.add(s.id);
    ranked.push({
      song: s,
      sortScore: entry.score + rng() * 6,
      artistKey: artistKeyOf(s),
      isSeed: isBySeedArtist(s, opts.seedArtistId, opts.seedArtistName),
    });
  }
  ranked.sort((a, b) => b.sortScore - a.sortScore);

  const distinctNonSeedArtists = new Set(
    ranked.filter((r) => !r.isSeed && r.artistKey).map((r) => r.artistKey),
  ).size;
  const hasOtherArtists = distinctNonSeedArtists > 0;

  // First pass: strictly enforce seed cap, non-seed cap, and no consecutive same artist.
  // Second pass (only if still short): relax non-seed cap while keeping no consecutive same artist.
  // Final pass (only if literally 1 artist available): allow consecutive tracks so list isn't empty.
  const usedIdx = new Set<number>();

  const runPass = (
    seedCap: number,
    otherCap: number,
    allowConsecutive: boolean,
  ) => {
    while (picked.length < targetCount) {
      let chosenIdx = -1;
      for (let i = 0; i < ranked.length; i++) {
        if (usedIdx.has(i)) continue;
        const item = ranked[i];
        if (!allowConsecutive && item.artistKey && item.artistKey === lastArtistKey) {
          continue;
        }
        if (item.isSeed) {
          if (hasOtherArtists && seedCount >= seedCap) continue;
        } else if (item.artistKey) {
          const cur = perArtistCount.get(item.artistKey) ?? 0;
          if (cur >= otherCap) continue;
        }
        chosenIdx = i;
        break;
      }
      if (chosenIdx < 0) break;
      usedIdx.add(chosenIdx);
      const item = ranked[chosenIdx];
      picked.push(item.song);
      if (item.isSeed) seedCount += 1;
      if (item.artistKey) {
        perArtistCount.set(item.artistKey, (perArtistCount.get(item.artistKey) ?? 0) + 1);
        lastArtistKey = item.artistKey;
      }
    }
  };

  runPass(baseSeedCap, maxPerOther, false);
  if (picked.length < targetCount) {
    runPass(baseSeedCap, maxPerOther + 3, false);
  }
  if (picked.length < targetCount) {
    runPass(baseSeedCap, targetCount, false);
  }
  if (picked.length < targetCount && !hasOtherArtists) {
    runPass(targetCount, targetCount, true);
  }

  return picked;
}

/**
 * Scores and selects up to `limit` similar albums by OTHER artists across Tiers 1–4.
 * Enforces max 2 albums per artist so the shelf stays diverse.
 */
export function scoreCandidateAlbums<T extends AlbumLike>(
  albums: T[],
  ctx: MultiSignalContext,
  excludeAlbumIds: Set<string>,
  excludeArtistKey: string,
  limit = 15,
): T[] {
  const exclArtist = excludeArtistKey.trim().toLowerCase();
  const seen = new Set<string>(excludeAlbumIds);
  const scored: { album: T; score: number; artistKey: string }[] = [];

  for (const album of albums) {
    if (!album?.id || seen.has(album.id)) continue;
    const aKey = artistKeyOf(album);
    if (exclArtist && aKey === exclArtist) continue;
    if (ctx.seedArtistId && album.artistId === ctx.seedArtistId) continue;
    seen.add(album.id);

    let score = 0;
    if (artistIsSimilar(album, ctx)) score += 100;
    if (aKey && ctx.coOccurringArtistScores) {
      const co = ctx.coOccurringArtistScores.get(aKey) ?? 0;
      if (co > 0) score += 55 + Math.min(25, co * 8);
    }
    if (ctx.seedGenres?.length) {
      score += genreOverlapScore(genresOfAlbum(album), ctx.seedGenres);
    }
    if (
      typeof ctx.seedYear === 'number' &&
      ctx.seedYear > 1900 &&
      typeof album.year === 'number' &&
      album.year > 1900 &&
      Math.abs(album.year - ctx.seedYear) <= 5
    ) {
      score += 14;
    }
    if (aKey && ctx.recentArtistKeys?.has(aKey)) {
      score += 10;
    }
    if (score > 0) {
      scored.push({ album, score, artistKey: aKey });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  const out: T[] = [];
  const perArtist = new Map<string, number>();
  for (const item of scored) {
    if (out.length >= limit) break;
    if (item.artistKey) {
      const n = perArtist.get(item.artistKey) ?? 0;
      if (n >= 2) continue;
      perArtist.set(item.artistKey, n + 1);
    }
    out.push(item.album);
  }
  return out;
}

/**
 * Ranks related artists from Tier 1 (similarArtists), Tier 2 (playlist/favorites co-occurrence),
 * and Tier 3 (fuzzy genre overlap inferred from songs/albums).
 */
export function scoreRelatedArtists<T extends ArtistLike>(
  artists: T[],
  ctx: MultiSignalContext,
  excludeArtistKey: string,
  catalogItems: { artistId?: string; artist?: string; genre?: string; genres?: GenreLike[] }[] = [],
  limit = 12,
): T[] {
  const excl = excludeArtistKey.trim().toLowerCase();
  const genresByArtist = new Map<string, Set<string>>();
  if (ctx.seedGenres?.length && catalogItems.length > 0) {
    for (const item of catalogItems) {
      const key = artistKeyOf(item);
      if (!key || key === excl) continue;
      const gList = genresOfSong(item);
      if (!gList.length) continue;
      let set = genresByArtist.get(key);
      if (!set) {
        set = new Set<string>();
        genresByArtist.set(key, set);
      }
      for (const g of gList) set.add(g);
    }
  }

  const seenKeys = new Set<string>();
  const scored: { artist: T; score: number }[] = [];

  for (const artist of artists) {
    if (!artist?.id || !artist.name) continue;
    const key = artistKeyOf(artist);
    if (!key || key === excl || seenKeys.has(key)) continue;
    if (ctx.seedArtistId && artist.id === ctx.seedArtistId) continue;
    seenKeys.add(key);

    let score = 0;
    if (ctx.similarArtistIds?.has(artist.id) || ctx.similarArtistNames?.has(key)) {
      score += 100;
    }
    const co = ctx.coOccurringArtistScores?.get(key) ?? 0;
    if (co > 0) {
      score += 55 + Math.min(25, co * 8);
    }
    const artistGenres = genresByArtist.get(key);
    if (artistGenres && ctx.seedGenres?.length) {
      score += genreOverlapScore([...artistGenres], ctx.seedGenres);
    }
    if (score > 0) {
      scored.push({ artist, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((s) => s.artist);
}
