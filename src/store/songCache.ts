/**
 * The song cache (#180): a copy on the phone of what gets streamed, kept up to
 * a size and evicted least recently played first.
 *
 * The song coming up next is fetched while the current one plays, so when its
 * turn comes it plays from the phone and is never streamed: the cache costs no
 * more data than streaming would. The song playing is fetched after it, which
 * is the one place a song goes over the network twice.
 *
 * Nothing here is a download. It has no catalog entry, no badge and no place in
 * the offline library shelves, and any of it can be dropped to make room. What
 * it does share with downloads is being playable without a connection, which
 * the player and the offline lists ask it about by id.
 */
import { Paths } from 'expo-file-system';
import * as FileSystem from 'expo-file-system/legacy';
import { create } from 'zustand';

import { streamHeaders, type Song, type SubsonicAuth } from '@/api/backend';
import { header, isErrorBody } from '@/lib/errorBody';
import { hashKey } from '@/lib/localLibrary';
import { lookupBySong, storageSongKey } from '@/lib/mediaKey';
import { serverProfileKey } from '@/lib/profileIdentity';
import { bump, netTally } from '@/lib/perfLog';
import { primaryUrl } from '@/lib/serverUrls';
import * as Db from '@/lib/songCacheDb';
import {
  atomicDownloadToCache,
  classifyCacheQuality,
  createSerialQueue,
  planCacheEviction,
  shouldAcceptIncomingCache,
} from '@/lib/songCachePolicy';
import { useAuthStore } from './auth';
import { fileSize, fileUrlFor, useDownloads } from './downloads';
import { useNetworkType } from './networkType';
import { useSettings } from './settings';

const ROOT_DIR = FileSystem.documentDirectory + 'song-cache/';
const GB = 1024 ** 3;
/** The cache stops filling before the phone gets this full. */
const MIN_FREE_BYTES = GB;

export type CacheEntry = Omit<Db.CacheRow, 'id'>;
type Target = { bitRate: number; format: string };

/** Same key as the profile's downloads. */
export function songCacheDir(auth: SubsonicAuth): string {
  return `${ROOT_DIR}${hashKey(`${primaryUrl(auth)}|${auth.username}`)}/`;
}

function activeDir(): string | null {
  const auth = useAuthStore.getState().auth;
  return auth ? songCacheDir(auth) : null;
}

function freeBytes(): number {
  try {
    return Paths.availableDiskSpace;
  } catch {
    return Infinity;
  }
}

interface SongCacheState {
  /** Song id (server) → its cached file. */
  entries: Record<string, CacheEntry>;
  hydrate: () => Promise<void>;
  /**
   * The songs worth having now, most wanted first. Replaces whatever was
   * waiting: only the current window of the queue matters. `targetFor` is the
   * quality each would be streamed at.
   */
  want: (songs: Song[], targetFor: (song: Song) => Target) => void;
  /** Marks a cached song as just played. */
  touch: (id: string) => void;
  /** Pins a song in cache (exempt from LRU eviction), fetching lossless if absent. */
  pinSong: (song: Song) => Promise<void>;
  /** Unpins a song so normal LRU eviction may reclaim it later. */
  unpinSong: (song: { id: string; _serverKey?: string }) => Promise<void>;
  /** Evicts down to the size limit. */
  trim: () => Promise<void>;
  remove: (ids: string[]) => Promise<void>;
  clear: () => Promise<void>;
  /** Everything cached, with the songs, last played first. */
  list: () => Promise<Db.CachedSong[]>;
  /** Drops an entry whose file is gone, and says whether it did. */
  forgetIfMissing: (id: string) => Promise<boolean>;
}

/** Bytes the cache holds. */
export function cacheBytes(entries: Record<string, CacheEntry>): number {
  let total = 0;
  for (const id in entries) total += entries[id].bytes;
  return total;
}

let hydrateRun = 0;
/** Whose entries are in memory. */
let loadedDir: string | null = null;
let wanted: { song: Song; target: Target }[] = [];
/** The window of the queue, which eviction leaves alone. */
let keep = new Set<string>();
const inFlight = new Set<string>();
const cacheQueue = createSerialQueue();
let running = false;
/** Bumped by `clear`, so a fetch that outlived it doesn't write into the void. */
let generation = 0;

export function cacheKeyFor(song: { id: string; _serverKey?: string }): string {
  const auth = useAuthStore.getState().auth;
  const primaryKey = auth ? serverProfileKey(auth) : undefined;
  return storageSongKey(song.id, song._serverKey, primaryKey);
}

function cacheable(song: Song, target?: Target): boolean {
  const key = cacheKeyFor(song);
  if (song.url || song.localUri || useDownloads.getState().files[key]) return false;
  const existing = useSongCache.getState().entries[key];
  if (!target) return !existing;
  return shouldAcceptIncomingCache(existing, classifyCacheQuality(target.bitRate));
}

/** Deletes orphaned `*.part` temp files left behind by interrupted writes. */
async function cleanupOrphanParts(dir: string): Promise<void> {
  const filesDir = `${dir}files/`;
  try {
    const names = await FileSystem.readDirectoryAsync(filesDir);
    for (const name of names) {
      if (name.endsWith('.part')) {
        await FileSystem.deleteAsync(`${filesDir}${name}`, { idempotent: true }).catch(() => {});
      }
    }
  } catch {
    // Directory may not exist yet.
  }
}

async function removeUnlocked(ids: string[]): Promise<void> {
  const dir = activeDir();
  const entries = useSongCache.getState().entries;
  const gone = ids.filter((id) => entries[id]);
  if (!dir || gone.length === 0) return;
  useSongCache.setState((st) => {
    const next = { ...st.entries };
    for (const id of gone) delete next[id];
    return { entries: next };
  });
  await Db.remove(dir, gone).catch(() => {});
  for (const id of gone) {
    await FileSystem.deleteAsync(entries[id].uri, { idempotent: true }).catch(() => {});
  }
}

async function trimUnlocked(): Promise<void> {
  const dir = activeDir();
  if (dir) await cleanupOrphanParts(dir);
  const limit = useSettings.getState().songCacheLimitGb * GB;
  const entries = useSongCache.getState().entries;
  const protectedIds = new Set<string>([...keep, ...inFlight]);
  const drop = planCacheEviction(entries, limit, protectedIds);
  if (drop.length > 0) await removeUnlocked(drop);
}

/** The song as written down: without the marks a queue or a list puts on it. */
function plain(song: Song): Song {
  const {
    localUri: _localUri,
    unavailable: _unavailable,
    queued: _queued,
    fromMix: _fromMix,
    ...rest
  } = song;
  return rest;
}

async function fetchOne(song: Song, target: Target, pinOnStore = false): Promise<void> {
  const { auth, offline, resolveAuthFor } = useAuthStore.getState();
  const { songCache, precacheNextTrack, downloadWifiOnly } = useSettings.getState();
  if (!auth || offline) return;
  if (!pinOnStore && !songCache && !precacheNextTrack) return;
  if (!cacheable(song, target)) return;
  // Silently, unlike a download: nobody asked for this one.
  if (!pinOnStore && downloadWifiOnly && useNetworkType.getState().cellular) return;
  if (freeBytes() < MIN_FREE_BYTES) return;
  const targetAuth = song._serverKey ? (resolveAuthFor(song._serverKey) ?? auth) : auth;
  const dir = songCacheDir(targetAuth);
  const entryKey = cacheKeyFor(song);
  const gen = generation;
  const { url, ext, bitRate } = fileUrlFor(targetAuth, song, target.bitRate, target.format);
  const incomingQuality = classifyCacheQuality(bitRate);
  const codec = (target.format && target.format !== 'raw' ? target.format : ext).toLowerCase();
  await FileSystem.makeDirectoryAsync(`${dir}files/`, { intermediates: true }).catch(() => {});
  const file = `${dir}files/${hashKey(entryKey)}.${ext}`;
  const tempFile = `${file}.part`;
  inFlight.add(entryKey);
  try {
    const committed = await atomicDownloadToCache({
      tempUri: tempFile,
      destUri: file,
      download: async (toUri) => {
        const reqHeaders = streamHeaders(targetAuth);
        const opts = Object.keys(reqHeaders).length > 0 ? { headers: reqHeaders } : undefined;
        const res = await FileSystem.downloadAsync(url, toUri, opts);
        const expectedBytes = Number(header(res.headers, 'content-length')) || 0;
        netTally('stream.view (cache)', expectedBytes);
        return {
          status: res.status,
          expectedBytes,
          isErrorBody: isErrorBody(res.headers),
        };
      },
      statSize: (uri) => fileSize(uri),
      move: (from, to) => FileSystem.moveAsync({ from, to }),
      remove: (uri) => FileSystem.deleteAsync(uri, { idempotent: true }),
      beforeCommit: async () => {
        if (gen !== generation || useDownloads.getState().files[entryKey]) return false;
        const existing = useSongCache.getState().entries[entryKey];
        if (!pinOnStore && !shouldAcceptIncomingCache(existing, incomingQuality)) return false;
        if (
          pinOnStore &&
          existing &&
          (existing.quality ?? classifyCacheQuality(existing.bitRate)) === 'lossless' &&
          incomingQuality === 'transcoded'
        ) {
          return false;
        }
        return true;
      },
      onCommit: async (bytes) => {
        await cacheQueue.enqueue(async () => {
          const existing = useSongCache.getState().entries[entryKey];
          if (gen !== generation || useDownloads.getState().files[entryKey]) {
            await FileSystem.deleteAsync(file, { idempotent: true }).catch(() => {});
            return;
          }
          const pinned = pinOnStore || !!existing?.pinned;
          const now = Date.now();
          await Db.insert(dir, {
            id: entryKey,
            uri: file,
            bytes,
            bitRate,
            playedAt: now,
            cachedAt: now,
            pinned,
            quality: incomingQuality,
            codec,
            song: plain(song),
          });
          const oldUri = existing?.uri;
          useSongCache.setState((st) => ({
            entries: {
              ...st.entries,
              [entryKey]: {
                uri: file,
                bytes,
                bitRate,
                playedAt: now,
                pinned,
                quality: incomingQuality,
                codec,
              },
            },
          }));
          if (oldUri && oldUri !== file) {
            await FileSystem.deleteAsync(oldUri, { idempotent: true }).catch(() => {});
          }
          bump('cache · stored a song');
          await trimUnlocked();
        });
      },
    });
    if (!committed) bump('cache · failed to store a song');
  } finally {
    inFlight.delete(entryKey);
  }
}

async function run(): Promise<void> {
  if (running) return;
  running = true;
  try {
    while (wanted.length > 0) {
      const next = wanted.shift()!;
      await fetchOne(next.song, next.target);
    }
  } finally {
    running = false;
  }
}

export const useSongCache = create<SongCacheState>((set, get) => ({
  entries: {},

  hydrate: async () => {
    const runId = ++hydrateRun;
    wanted = [];
    const dir = activeDir();
    // The last profile's: two accounts of one server share their song ids.
    if (dir !== loadedDir) set({ entries: {} });
    loadedDir = dir;
    let entries: Record<string, CacheEntry> = {};
    if (dir && (await FileSystem.getInfoAsync(dir).catch(() => null))?.exists) {
      await cleanupOrphanParts(dir);
      try {
        for (const { id, ...rest } of await Db.allRows(dir)) entries[id] = rest;
      } catch {
        entries = {};
      }
    }
    if (runId !== hydrateRun) return;
    set({ entries });
  },

  want: (songs, targetFor) => {
    keep = new Set(songs.map((s) => cacheKeyFor(s)));
    wanted = songs
      .map((song) => ({ song, target: targetFor(song) }))
      .filter(({ song, target }) => cacheable(song, target));
    void run();
  },

  touch: (id) => {
    const entry = get().entries[id];
    const dir = activeDir();
    if (!entry || !dir) return;
    const now = Date.now();
    set((st) => ({ entries: { ...st.entries, [id]: { ...entry, playedAt: now } } }));
    void Db.touch(dir, id, now).catch(() => {});
  },

  pinSong: async (song) => {
    const key = cacheKeyFor(song);
    const dir = activeDir();
    const existing = get().entries[key];
    if (existing && dir) {
      await cacheQueue.enqueue(async () => {
        const cur = get().entries[key];
        if (!cur) return;
        set((st) => ({ entries: { ...st.entries, [key]: { ...cur, pinned: true } } }));
        await Db.setPinned(dir, key, true).catch(() => {});
      });
      return;
    }
    await fetchOne(song, { bitRate: 0, format: 'raw' }, true);
  },

  unpinSong: async (song) => {
    const key = cacheKeyFor(song);
    const dir = activeDir();
    if (!dir || !get().entries[key]) return;
    await cacheQueue.enqueue(async () => {
      const cur = get().entries[key];
      if (!cur) return;
      set((st) => ({ entries: { ...st.entries, [key]: { ...cur, pinned: false } } }));
      await Db.setPinned(dir, key, false).catch(() => {});
      await trimUnlocked();
    });
  },

  trim: () => cacheQueue.enqueue(trimUnlocked),

  remove: (ids) => cacheQueue.enqueue(() => removeUnlocked(ids)),

  clear: () =>
    cacheQueue.enqueue(async () => {
      const dir = activeDir();
      wanted = [];
      generation++;
      set({ entries: {} });
      if (!dir) return;
      await Db.closeCacheDb(dir);
      await FileSystem.deleteAsync(dir, { idempotent: true }).catch(() => {});
    }),

  list: async () => {
    const dir = activeDir();
    if (!dir || Object.keys(get().entries).length === 0) return [];
    return Db.allSongs(dir).catch(() => []);
  },

  forgetIfMissing: async (id) => {
    const entry = get().entries[id];
    if (!entry) return false;
    try {
      const info = await FileSystem.getInfoAsync(entry.uri);
      if (info.exists && ((info as { size?: number }).size ?? 1) > 0) return false;
    } catch {
      return false;
    }
    await get().remove([id]);
    return true;
  },
}));

/**
 * Empties one profile's cache, whether or not it is the one signed in: the
 * Navidrome id repair rewrites every id, and a cache is cheaper to refill than
 * to remap.
 */
export async function clearSongCacheFor(auth: SubsonicAuth): Promise<void> {
  const dir = songCacheDir(auth);
  if (activeDir() === dir) {
    await useSongCache.getState().clear();
    return;
  }
  await Db.closeCacheDb(dir);
  await FileSystem.deleteAsync(dir, { idempotent: true }).catch(() => {});
}

/** The file of a cached song, if there is one. */
export function cachedUri(id: string): string | undefined {
  return useSongCache.getState().entries[id]?.uri;
}

/** Full cache entry lookup for multi-server songs. */
export function cachedEntryFor(song: { id: string; _serverKey?: string }): CacheEntry | undefined {
  const auth = useAuthStore.getState().auth;
  const primaryKey = auth ? serverProfileKey(auth) : undefined;
  return lookupBySong(useSongCache.getState().entries, song, primaryKey);
}

/** Collision-free cached file lookup for multi-server songs. */
export function cachedUriFor(song: { id: string; _serverKey?: string }): string | undefined {
  return cachedEntryFor(song)?.uri;
}

// A song that gets downloaded no longer needs its cached copy.
useDownloads.subscribe((s, prev) => {
  if (s.files === prev.files) return;
  const entries = useSongCache.getState().entries;
  const dups: string[] = [];
  for (const id in entries) if (s.files[id]) dups.push(id);
  if (dups.length > 0) void useSongCache.getState().remove(dups);
});
