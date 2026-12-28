/**
 * Direct LAN media sources store (SMB / WebDAV / FTP).
 * Server metadata is persisted via `@/lib/storage`; passwords live in
 * `expo-secure-store` under `reresonus.lan.pw.<id>`.
 */
import * as SecureStore from 'expo-secure-store';
import { create } from 'zustand';

import { getItem, setItem } from '@/lib/storage';

const STORAGE_KEY = 'reresonus.lan.sources';
const PW_PREFIX = 'reresonus.lan.pw.';

export type LanProtocol = 'smb' | 'webdav' | 'ftp';

export interface LanSource {
  id: string;
  name: string;
  protocol: LanProtocol;
  /** Hostname/IP for SMB/FTP, or full http(s)://host:port/base URL for WebDAV. */
  hostOrUrl: string;
  port: number;
  share?: string;
  domain?: string;
  rootPath: string;
  username: string;
}

interface LanSourcesState {
  hydrated: boolean;
  sources: LanSource[];
  hydrate: () => Promise<void>;
  addSource: (source: Omit<LanSource, 'id'>, password: string) => Promise<LanSource>;
  removeSource: (id: string) => Promise<void>;
  getPassword: (id: string) => Promise<string>;
}

function makeId(): string {
  return `lan_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

async function persistSources(sources: LanSource[]) {
  try {
    await setItem(STORAGE_KEY, JSON.stringify(sources));
  } catch {
    // ignore
  }
}

export const useLanSources = create<LanSourcesState>((set, get) => ({
  hydrated: false,
  sources: [],

  hydrate: async () => {
    try {
      const raw = await getItem(STORAGE_KEY);
      const parsed = raw ? (JSON.parse(raw) as LanSource[]) : [];
      set({ sources: Array.isArray(parsed) ? parsed : [], hydrated: true });
    } catch {
      set({ sources: [], hydrated: true });
    }
  },

  addSource: async (input, password) => {
    const id = makeId();
    const source: LanSource = { ...input, id };
    const next = [...get().sources, source];
    set({ sources: next });
    await persistSources(next);
    if (password) {
      try {
        await SecureStore.setItemAsync(`${PW_PREFIX}${id}`, password);
      } catch {
        // ignore if secure store unavailable
      }
    }
    return source;
  },

  removeSource: async (id) => {
    const next = get().sources.filter((s) => s.id !== id);
    set({ sources: next });
    await persistSources(next);
    try {
      await SecureStore.deleteItemAsync(`${PW_PREFIX}${id}`);
    } catch {
      // ignore
    }
  },

  getPassword: async (id) => {
    try {
      return (await SecureStore.getItemAsync(`${PW_PREFIX}${id}`)) ?? '';
    } catch {
      return '';
    }
  },
}));
