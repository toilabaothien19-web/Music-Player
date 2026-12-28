/**
 * Playlists marked for AUTO DOWNLOAD (per profile) with optional storage
 * quota control (`quotas`: MB, `0` = unlimited).
 *
 * When a playlist or Smart Playlist changes and Wi-Fi is available (respecting
 * `downloadWifiOnly`), missing tracks within the quota are downloaded and
 * tracks previously managed by this playlist that fell out of the list or
 * exceed the quota are cleaned up — unless still managed by another playlist.
 */
import { create } from 'zustand';

import { getPlaylist, getStarred } from '@/api/data';
import { type Playlist, type Song } from '@/api/subsonic';
import { hashKey } from '@/lib/localLibrary';
import { storageSongKey } from '@/lib/mediaKey';
import type { Remap } from '@/lib/navidromeRemap';
import { remapKeys } from '@/lib/navidromeRemap';
import { serverProfileKey } from '@/lib/profileIdentity';
import { profileScopeGuard } from '@/lib/profileScope';
import { evaluateSmartPlaylist, type SmartPlaylist } from '@/lib/smartPlaylistEngine';
import { getItem, setItem } from '@/lib/storage';
import { profileScopeId, useAuthStore } from '@/store/auth';
import { downloadedFileFor, fileSize, useDownloads } from '@/store/downloads';
import { useNetworkType } from '@/store/networkType';
import { useSettings } from '@/store/settings';

export const FAVORITES_AUTODL_ID = '__favorites__';
export const OFFLINE_QUOTA_PRESETS_MB = [500, 1024, 2048, 0] as const;

const KEY = 'resonus.autodl';
const QUOTA_KEY = 'resonus.autodl.quotas';
const MANAGED_KEY = 'resonus.autodl.managed';

function storeKey(base = KEY): string {
  return `${base}.${hashKey(profileScopeId())}`;
}

const scope = profileScopeGuard();

function canRun(background: boolean): boolean {
  const { offline, auth } = useAuthStore.getState();
  if (offline || !auth) return false;
  if (background && useSettings.getState().downloadWifiOnly && useNetworkType.getState().cellular) {
    return false;
  }
  return true;
}

function estimateSongBytes(song: Song): number {
  const kbps = song.bitRate && song.bitRate > 0 ? song.bitRate : 320;
  const sec = song.duration && song.duration > 0 ? song.duration : 240;
  // kbps * 1000 / 8 = kbps * 125 bytes/sec
  return Math.round(kbps * 125 * sec);
}

/**
 * Selects songs in order that fit inside `maxCacheMb` (0 = unlimited).
 */
async function selectWithinQuota(songs: Song[], maxCacheMb: number): Promise<Song[]> {
  if (!maxCacheMb || maxCacheMb <= 0) return songs;
  const limitBytes = maxCacheMb * 1024 * 1024;
  const files = useDownloads.getState().files;
  const selected: Song[] = [];
  let used = 0;

  for (const song of songs) {
    const existing = downloadedFileFor(files, song);
    const bytes = existing
      ? (await fileSize(existing).catch(() => 0)) || estimateSongBytes(song)
      : estimateSongBytes(song);
    if (selected.length > 0 && used + bytes > limitBytes) break;
    selected.push(song);
    used += bytes;
  }
  return selected;
}

function entryKeyFor(song: Song): string {
  const auth = useAuthStore.getState().auth;
  const primary = auth ? serverProfileKey(auth) : undefined;
  return storageSongKey(song.id, song._serverKey, primary);
}

interface AutoDownloadsState {
  /** Server playlist id → marked for auto-download. */
  ids: Record<string, true>;
  /** Playlist id (regular or smart) → storage cap in MB (`0` = unlimited). */
  quotas: Record<string, number>;
  /** Playlist id → song storage keys managed by auto-sync for safe pruning. */
  managedSongs: Record<string, string[]>;
  toggle: (playlistId: string) => void;
  setQuota: (playlistId: string, maxCacheMb: number) => void;
  forget: (playlistId: string) => void;
  remapIds: (f: Remap) => void;
  reconcile: (playlistId: string, background?: boolean) => Promise<void>;
  reconcileKnown: (playlist: Playlist, songs: Song[], background?: boolean) => Promise<void>;
  reconcileFavoritesKnown: (songs: Song[], background?: boolean) => Promise<void>;
  reconcileSmartPlaylist: (
    playlist: SmartPlaylist,
    songPool: Song[],
    background?: boolean,
  ) => Promise<{ targetCount: number; removedCount: number }>;
  reconcileAll: () => Promise<void>;
  hydrate: () => Promise<void>;
}

async function applyQuotaAndPrune(
  ownerKey: string,
  allSongs: Song[],
  maxCacheMb: number,
  downloadFn: (targetSongs: Song[]) => Promise<void>,
  state: Pick<AutoDownloadsState, 'managedSongs'>,
  setManaged: (next: Record<string, string[]>) => void,
): Promise<{ targetCount: number; removedCount: number }> {
  const targetSongs = await selectWithinQuota(allSongs, maxCacheMb);
  const targetKeys = targetSongs.map(entryKeyFor);
  const targetSet = new Set(targetKeys);
  const prevKeys = state.managedSongs[ownerKey] ?? [];

  await downloadFn(targetSongs);

  // Only remove songs that were previously managed by THIS playlist and are
  // neither in the new target set nor managed by any other synced playlist.
  const otherManaged = new Set<string>();
  for (const [k, list] of Object.entries(state.managedSongs)) {
    if (k === ownerKey) continue;
    for (const id of list) otherManaged.add(id);
  }
  const removable = prevKeys.filter((k) => !targetSet.has(k) && !otherManaged.has(k));
  if (removable.length > 0 && maxCacheMb > 0) {
    await useDownloads.getState().deleteSongs(removable);
  }

  const nextManaged = { ...state.managedSongs, [ownerKey]: targetKeys };
  setManaged(nextManaged);
  return { targetCount: targetSongs.length, removedCount: maxCacheMb > 0 ? removable.length : 0 };
}

export const useAutoDownloads = create<AutoDownloadsState>((set, get) => ({
  ids: {},
  quotas: {},
  managedSongs: {},

  toggle: (playlistId) => {
    const ids = { ...get().ids };
    if (ids[playlistId]) delete ids[playlistId];
    else ids[playlistId] = true;
    set({ ids });
    const key = storeKey(KEY);
    if (scope.owns(key)) void setItem(key, JSON.stringify(ids));
  },

  setQuota: (playlistId, maxCacheMb) => {
    const quotas = { ...get().quotas, [playlistId]: Math.max(0, maxCacheMb) };
    set({ quotas });
    const key = storeKey(QUOTA_KEY);
    if (scope.owns(storeKey(KEY))) void setItem(key, JSON.stringify(quotas));
  },

  forget: (playlistId) => {
    if (get().ids[playlistId]) get().toggle(playlistId);
    const nextManaged = { ...get().managedSongs };
    if (playlistId in nextManaged) {
      delete nextManaged[playlistId];
      set({ managedSongs: nextManaged });
      if (scope.owns(storeKey(KEY))) void setItem(storeKey(MANAGED_KEY), JSON.stringify(nextManaged));
    }
  },

  remapIds: (f) => {
    const ids = remapKeys(get().ids, f);
    const quotas = remapKeys(get().quotas, f);
    set({ ids, quotas });
    const key = storeKey(KEY);
    if (scope.owns(key)) {
      void setItem(key, JSON.stringify(ids));
      void setItem(storeKey(QUOTA_KEY), JSON.stringify(quotas));
    }
  },

  reconcile: async (playlistId, background = false) => {
    if (!get().ids[playlistId] || !canRun(background)) return;
    const key = storeKey(KEY);
    try {
      if (playlistId === FAVORITES_AUTODL_ID) {
        const { songs } = await getStarred();
        if (key !== storeKey(KEY)) return;
        await get().reconcileFavoritesKnown(songs, background);
      } else {
        const { playlist, songs } = await getPlaylist(playlistId);
        if (key !== storeKey(KEY)) return;
        await get().reconcileKnown(playlist, songs, background);
      }
    } catch {
      // Network down or other: retried on next trigger.
    }
  },

  reconcileKnown: async (playlist, songs, background = false) => {
    if (!get().ids[playlist.id] || !canRun(background)) return;
    try {
      const quotaMb = get().quotas[playlist.id] ?? 0;
      await applyQuotaAndPrune(
        playlist.id,
        songs,
        quotaMb,
        (target) => useDownloads.getState().downloadPlaylist(playlist, target),
        { managedSongs: get().managedSongs },
        (nextManaged) => {
          set({ managedSongs: nextManaged });
          if (scope.owns(storeKey(KEY))) {
            void setItem(storeKey(MANAGED_KEY), JSON.stringify(nextManaged));
          }
        },
      );
    } catch {
      // Retried later.
    }
  },

  reconcileFavoritesKnown: async (songs, background = false) => {
    if (!get().ids[FAVORITES_AUTODL_ID] || !canRun(background)) return;
    try {
      const quotaMb = get().quotas[FAVORITES_AUTODL_ID] ?? 0;
      await applyQuotaAndPrune(
        FAVORITES_AUTODL_ID,
        songs,
        quotaMb,
        (target) => useDownloads.getState().downloadFavorites(target),
        { managedSongs: get().managedSongs },
        (nextManaged) => {
          set({ managedSongs: nextManaged });
          if (scope.owns(storeKey(KEY))) {
            void setItem(storeKey(MANAGED_KEY), JSON.stringify(nextManaged));
          }
        },
      );
    } catch {
      // Retried later.
    }
  },

  reconcileSmartPlaylist: async (playlist, songPool, background = false) => {
    if (!playlist.autoCache || !canRun(background)) {
      return { targetCount: 0, removedCount: 0 };
    }
    const auth = useAuthStore.getState().auth;
    const primaryServerKey = auth ? serverProfileKey(auth) : undefined;
    const matched = evaluateSmartPlaylist(playlist, songPool, { primaryServerKey });
    const quotaMb = playlist.maxCacheMb ?? get().quotas[playlist.id] ?? 0;
    const fakePlaylist: Playlist = {
      id: playlist.id,
      name: playlist.name,
      songCount: matched.length,
    };
    return applyQuotaAndPrune(
      playlist.id,
      matched,
      quotaMb,
      (target) => useDownloads.getState().downloadPlaylist(fakePlaylist, target),
      { managedSongs: get().managedSongs },
      (nextManaged) => {
        set({ managedSongs: nextManaged });
        if (scope.owns(storeKey(KEY))) {
          void setItem(storeKey(MANAGED_KEY), JSON.stringify(nextManaged));
        }
      },
    );
  },

  reconcileAll: async () => {
    for (const id of Object.keys(get().ids)) {
      await get().reconcile(id, true);
    }
    try {
      const { collectSmartPlaylistPool, useSmartPlaylists } = await import('./smartPlaylists');
      const smartItems = useSmartPlaylists.getState().items.filter((sp) => sp.autoCache);
      if (smartItems.length > 0 && canRun(true)) {
        const pool = await collectSmartPlaylistPool();
        for (const sp of smartItems) {
          await get().reconcileSmartPlaylist(sp, pool, true);
        }
      }
    } catch {
      // Safe fallback if smart playlist sync cannot run right now.
    }
  },

  hydrate: async () => {
    const key = storeKey(KEY);
    const token = scope.start();
    try {
      const [rawIds, rawQuotas, rawManaged] = await Promise.all([
        getItem(key),
        getItem(storeKey(QUOTA_KEY)),
        getItem(storeKey(MANAGED_KEY)),
      ]);
      if (!scope.accept(token, key)) return;
      set({
        ids: rawIds ? (JSON.parse(rawIds) as Record<string, true>) : {},
        quotas: rawQuotas ? (JSON.parse(rawQuotas) as Record<string, number>) : {},
        managedSongs: rawManaged ? (JSON.parse(rawManaged) as Record<string, string[]>) : {},
      });
    } catch {
      if (scope.accept(token, key)) set({ ids: {}, quotas: {}, managedSongs: {} });
    }
  },
}));
