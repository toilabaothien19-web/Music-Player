/**
 * Per-profile Smart Playlists store backed by the existing key-value storage.
 * Seeds 4 sample presets on first run; users may freely edit or delete any.
 */
import { create } from 'zustand';

import { getSongList, getStarred, type Song } from '@/api/data';
import { hashKey } from '@/lib/localLibrary';
import { profileScopeGuard } from '@/lib/profileScope';
import { getItem, setItem } from '@/lib/storage';
import {
  defaultSmartPlaylists,
  type SmartPlaylist,
} from '@/lib/smartPlaylistEngine';
import { profileScopeId, useAuthStore } from './auth';
import { useLibraryMirror } from './libraryMirror';

const KEY = 'resonus.smartPlaylists';

function storeKey(): string {
  return `${KEY}.${hashKey(profileScopeId())}`;
}

const scope = profileScopeGuard();

interface SmartPlaylistsState {
  items: SmartPlaylist[];
  hydrated: boolean;
  hydrate: () => Promise<void>;
  create: (input: Omit<SmartPlaylist, 'id' | 'createdAt' | 'updatedAt'>) => SmartPlaylist;
  update: (id: string, patch: Partial<Omit<SmartPlaylist, 'id' | 'createdAt'>>) => void;
  remove: (id: string) => void;
  setOfflineSync: (id: string, autoCache: boolean, maxCacheMb?: number) => void;
}

function persist(items: SmartPlaylist[]): void {
  const key = storeKey();
  if (scope.owns(key)) {
    void setItem(key, JSON.stringify(items));
  }
}

export const useSmartPlaylists = create<SmartPlaylistsState>((set, get) => ({
  items: [],
  hydrated: false,

  hydrate: async () => {
    const key = storeKey();
    const token = scope.start();
    try {
      const raw = await getItem(key);
      if (!scope.accept(token, key)) return;
      if (!raw) {
        const seeded = defaultSmartPlaylists();
        set({ items: seeded, hydrated: true });
        void setItem(key, JSON.stringify(seeded));
        return;
      }
      const parsed = JSON.parse(raw) as unknown;
      const list = Array.isArray(parsed) ? (parsed as SmartPlaylist[]) : defaultSmartPlaylists();
      set({ items: list, hydrated: true });
    } catch {
      if (scope.accept(token, key)) {
        set({ items: defaultSmartPlaylists(), hydrated: true });
      }
    }
  },

  create: (input) => {
    const now = Date.now();
    const created: SmartPlaylist = {
      ...input,
      id: `smart-${now}-${Math.random().toString(36).slice(2, 7)}`,
      createdAt: now,
      updatedAt: now,
    };
    const next = [created, ...get().items];
    set({ items: next });
    persist(next);
    return created;
  },

  update: (id, patch) => {
    const next = get().items.map((sp) =>
      sp.id === id ? { ...sp, ...patch, updatedAt: Date.now() } : sp,
    );
    set({ items: next });
    persist(next);
  },

  remove: (id) => {
    const next = get().items.filter((sp) => sp.id !== id);
    set({ items: next });
    persist(next);
  },

  setOfflineSync: (id, autoCache, maxCacheMb) => {
    const next = get().items.map((sp) =>
      sp.id === id
        ? {
            ...sp,
            autoCache,
            ...(maxCacheMb !== undefined ? { maxCacheMb } : {}),
            updatedAt: Date.now(),
          }
        : sp,
    );
    set({ items: next });
    persist(next);
  },
}));

/**
 * Collects the song pool for evaluating Smart Playlists from Unified Local DB,
 * falling back to online starred/songs when the local mirror is still sparse.
 */
export async function collectSmartPlaylistPool(): Promise<Song[]> {
  const byKey = new Map<string, Song>();
  const add = (songs: Song[]) => {
    for (const s of songs) {
      if (!s?.id) continue;
      const k = `${s._serverKey ?? ''}:${s.id}`;
      if (!byKey.has(k)) byKey.set(k, s);
    }
  };

  try {
    add(await useLibraryMirror.getState().getUnifiedSongs('all'));
  } catch {
    // ignore
  }

  const { auth, offline } = useAuthStore.getState();
  if (auth && !offline && byKey.size < 100) {
    const [starredRes, songsRes] = await Promise.allSettled([
      getStarred(),
      getSongList('server', 250, 0),
    ]);
    if (starredRes.status === 'fulfilled') add(starredRes.value.songs);
    if (songsRes.status === 'fulfilled') add(songsRes.value);
  }

  return [...byKey.values()];
}
