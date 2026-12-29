/**
 * Pure Smart Playlist rule engine. Runs locally in microseconds over unified
 * songs (works seamlessly both online and offline).
 */
import type { Song } from '@/api/subsonic';

export type SmartRuleField =
  | 'genre'
  | 'artist'
  | 'album'
  | 'codec'
  | 'bitDepth'
  | 'sampleRate'
  | 'rating'
  | 'favorited'
  | 'year'
  | 'playCount'
  | 'notPlayedDays'
  | 'addedWithinDays'
  | 'serverKey';

export type SmartRuleOp =
  | 'contains'
  | 'equals'
  | 'gte'
  | 'lte'
  | 'between'
  | 'isTrue'
  | 'isFalse';

export interface SmartRule {
  id: string;
  field: SmartRuleField;
  op: SmartRuleOp;
  value?: string | number | boolean;
  /** Upper bound used by `between` (e.g. year range). */
  valueTo?: number;
}

export type SmartSortBy =
  | 'title'
  | 'artist'
  | 'album'
  | 'year'
  | 'playCount'
  | 'rating'
  | 'played'
  | 'added'
  | 'sampleRate'
  | 'bitDepth'
  | 'random';

export interface SmartPlaylist {
  id: string;
  name: string;
  matchMode: 'all' | 'any';
  rules: SmartRule[];
  sortBy: SmartSortBy;
  sortDir: 'asc' | 'desc';
  limit?: number;
  autoCache?: boolean;
  /** Storage limit in MB for automatic offline sync (`0` or undefined = unlimited). */
  maxCacheMb?: number;
  createdAt: number;
  updatedAt: number;
}

export interface SmartEvalContext {
  nowMs?: number;
  favoriteIds?: ReadonlySet<string>;
  primaryServerKey?: string;
}

export const ALL_SMART_FIELDS: SmartRuleField[] = [
  'genre',
  'artist',
  'album',
  'codec',
  'bitDepth',
  'sampleRate',
  'rating',
  'favorited',
  'year',
  'playCount',
  'notPlayedDays',
  'addedWithinDays',
  'serverKey',
];

export const ALL_SMART_SORTS: SmartSortBy[] = [
  'added',
  'played',
  'playCount',
  'rating',
  'sampleRate',
  'bitDepth',
  'year',
  'title',
  'artist',
  'album',
  'random',
];

export function operatorsForField(field: SmartRuleField): SmartRuleOp[] {
  switch (field) {
    case 'genre':
    case 'codec':
      return ['equals', 'contains'];
    case 'artist':
    case 'album':
      return ['contains', 'equals'];
    case 'bitDepth':
    case 'sampleRate':
    case 'playCount':
    case 'rating':
      return ['gte', 'lte', 'equals'];
    case 'year':
      return ['between', 'gte', 'lte', 'equals'];
    case 'favorited':
      return ['isTrue', 'isFalse'];
    case 'notPlayedDays':
    case 'addedWithinDays':
      return ['gte', 'lte'];
    case 'serverKey':
      return ['equals'];
  }
}

function normalizeCodec(raw: string): string {
  const clean = raw.trim().toLowerCase().replace(/^\./, '');
  if (clean === 'dsf' || clean === 'dff' || clean === 'dsd') return 'dsd';
  if (clean === 'm4a') return 'aac';
  if (clean === 'oga' || clean === 'vorbis') return 'ogg';
  return clean;
}

function parseTimestampMs(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : undefined;
}

function songAddedMs(song: Song): number | undefined {
  const anySong = song as Song & { created?: string };
  return parseTimestampMs(anySong.created);
}

function songPlayedMs(song: Song): number | undefined {
  return parseTimestampMs(song.played);
}

function songGenres(song: Song): string[] {
  const out: string[] = [];
  if (song.genre) out.push(song.genre.toLowerCase());
  for (const g of song.genres ?? []) {
    if (g?.name) out.push(g.name.toLowerCase());
  }
  return out;
}

function matchString(haystack: string, op: SmartRuleOp, targetRaw: string): boolean {
  const needle = targetRaw.trim().toLowerCase();
  if (!needle) return true;
  if (op === 'equals') return haystack === needle;
  return haystack.includes(needle);
}

function matchNumber(actual: number | undefined, op: SmartRuleOp, value: number, valueTo?: number): boolean {
  if (actual == null || !Number.isFinite(actual)) return false;
  switch (op) {
    case 'gte':
      return actual >= value;
    case 'lte':
      return actual <= value;
    case 'equals':
      return actual === value;
    case 'between': {
      const hi = valueTo != null && Number.isFinite(valueTo) ? valueTo : value;
      const lo = Math.min(value, hi);
      const max = Math.max(value, hi);
      return actual >= lo && actual <= max;
    }
    default:
      return false;
  }
}

export function matchesSmartRule(
  song: Song,
  rule: SmartRule,
  ctx: SmartEvalContext = {},
): boolean {
  const nowMs = ctx.nowMs ?? Date.now();
  const DAY_MS = 86_400_000;

  switch (rule.field) {
    case 'genre': {
      const target = String(rule.value ?? '');
      const genres = songGenres(song);
      if (genres.length === 0) return target.trim().length === 0;
      return genres.some((g) => matchString(g, rule.op, target));
    }
    case 'artist': {
      const target = String(rule.value ?? '');
      const artist = (song.artist ?? '').toLowerCase();
      return matchString(artist, rule.op, target);
    }
    case 'album': {
      const target = String(rule.value ?? '');
      const album = (song.album ?? '').toLowerCase();
      return matchString(album, rule.op, target);
    }
    case 'codec': {
      const target = normalizeCodec(String(rule.value ?? ''));
      if (!target) return true;
      const actual = normalizeCodec(song.suffix ?? '');
      if (!actual) return false;
      return rule.op === 'equals' ? actual === target : actual.includes(target);
    }
    case 'bitDepth': {
      const num = Number(rule.value);
      if (!Number.isFinite(num)) return true;
      return matchNumber(song.bitDepth, rule.op, num, rule.valueTo);
    }
    case 'sampleRate': {
      const num = Number(rule.value);
      if (!Number.isFinite(num)) return true;
      return matchNumber(song.samplingRate, rule.op, num, rule.valueTo);
    }
    case 'rating': {
      const num = Number(rule.value);
      if (!Number.isFinite(num)) return true;
      return matchNumber(song.userRating ?? 0, rule.op, num, rule.valueTo);
    }
    case 'favorited': {
      const isFav = !!song.starred || !!ctx.favoriteIds?.has(song.id);
      return rule.op === 'isFalse' ? !isFav : isFav;
    }
    case 'year': {
      const num = Number(rule.value);
      if (!Number.isFinite(num)) return true;
      return matchNumber(song.year, rule.op, num, rule.valueTo);
    }
    case 'playCount': {
      const num = Number(rule.value);
      if (!Number.isFinite(num)) return true;
      return matchNumber(song.playCount ?? 0, rule.op, num, rule.valueTo);
    }
    case 'notPlayedDays': {
      const days = Number(rule.value);
      if (!Number.isFinite(days) || days < 0) return true;
      const playedMs = songPlayedMs(song);
      if (playedMs == null) {
        // Never played counts as "not played for >= N days".
        return rule.op !== 'lte';
      }
      const elapsedDays = (nowMs - playedMs) / DAY_MS;
      return rule.op === 'lte' ? elapsedDays <= days : elapsedDays >= days;
    }
    case 'addedWithinDays': {
      const days = Number(rule.value);
      if (!Number.isFinite(days) || days < 0) return true;
      const addedMs = songAddedMs(song);
      if (addedMs == null) return false;
      const elapsedDays = (nowMs - addedMs) / DAY_MS;
      return rule.op === 'gte' ? elapsedDays >= days : elapsedDays <= days;
    }
    case 'serverKey': {
      const target = String(rule.value ?? '').trim();
      if (!target) return true;
      const actual = song._serverKey ?? ctx.primaryServerKey ?? '';
      return actual === target;
    }
  }
}

function compareSongs(a: Song, b: Song, sortBy: SmartSortBy): number {
  switch (sortBy) {
    case 'title':
      return (a.title ?? '').localeCompare(b.title ?? '');
    case 'artist':
      return (a.artist ?? '').localeCompare(b.artist ?? '');
    case 'album':
      return (a.album ?? '').localeCompare(b.album ?? '');
    case 'year':
      return (a.year ?? 0) - (b.year ?? 0);
    case 'playCount':
      return (a.playCount ?? 0) - (b.playCount ?? 0);
    case 'rating':
      return (a.userRating ?? 0) - (b.userRating ?? 0);
    case 'played':
      return (songPlayedMs(a) ?? 0) - (songPlayedMs(b) ?? 0);
    case 'added':
      return (songAddedMs(a) ?? 0) - (songAddedMs(b) ?? 0);
    case 'sampleRate':
      return (a.samplingRate ?? 0) - (b.samplingRate ?? 0);
    case 'bitDepth':
      return (a.bitDepth ?? 0) - (b.bitDepth ?? 0);
    case 'random':
      return 0;
  }
}

export function evaluateSmartPlaylist(
  playlist: SmartPlaylist,
  songs: readonly Song[],
  ctx: SmartEvalContext = {},
): Song[] {
  const matched =
    playlist.rules.length === 0
      ? [...songs]
      : songs.filter((song) =>
          playlist.matchMode === 'all'
            ? playlist.rules.every((r) => matchesSmartRule(song, r, ctx))
            : playlist.rules.some((r) => matchesSmartRule(song, r, ctx)),
        );

  if (playlist.sortBy === 'random') {
    for (let i = matched.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = matched[i];
      matched[i] = matched[j];
      matched[j] = tmp;
    }
  } else {
    const dir = playlist.sortDir === 'desc' ? -1 : 1;
    matched.sort((a, b) => compareSongs(a, b, playlist.sortBy) * dir);
  }

  if (playlist.limit && playlist.limit > 0) {
    return matched.slice(0, playlist.limit);
  }
  return matched;
}

/** Four built-in editable/deletable starter Smart Playlists. */
export function defaultSmartPlaylists(): SmartPlaylist[] {
  const now = Date.now();
  return [
    {
      id: 'smart-hires-24bit',
      name: 'Hi-Res Lossless (24-bit+)',
      matchMode: 'any',
      rules: [
        { id: 'r1', field: 'bitDepth', op: 'gte', value: 24 },
        { id: 'r2', field: 'sampleRate', op: 'gte', value: 48000 },
        { id: 'r3', field: 'codec', op: 'equals', value: 'DSD' },
      ],
      sortBy: 'sampleRate',
      sortDir: 'desc',
      limit: 100,
      autoCache: false,
      maxCacheMb: 1024,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'smart-recently-added',
      name: 'Recently added',
      matchMode: 'all',
      rules: [{ id: 'r1', field: 'addedWithinDays', op: 'lte', value: 30 }],
      sortBy: 'added',
      sortDir: 'desc',
      limit: 100,
      autoCache: false,
      maxCacheMb: 1024,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'smart-forgotten-favorites',
      name: 'Forgotten favorites',
      matchMode: 'all',
      rules: [
        { id: 'r1', field: 'favorited', op: 'isTrue' },
        { id: 'r2', field: 'notPlayedDays', op: 'gte', value: 30 },
      ],
      sortBy: 'played',
      sortDir: 'asc',
      limit: 50,
      autoCache: false,
      maxCacheMb: 500,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'smart-most-played',
      name: 'Most played',
      matchMode: 'all',
      rules: [{ id: 'r1', field: 'playCount', op: 'gte', value: 1 }],
      sortBy: 'playCount',
      sortDir: 'desc',
      limit: 50,
      autoCache: false,
      maxCacheMb: 500,
      createdAt: now,
      updatedAt: now,
    },
  ];
}
