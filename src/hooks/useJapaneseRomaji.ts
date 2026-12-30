/**
 * React hook resolving Japanese Romaji for lyric lines with persistent
 * on-device FileSystem caching (`romaji-cache/`). Pure-Kana lines convert
 * offline synchronously; Kanji lines fetch once online when `enabled` is true.
 */
import * as FileSystem from 'expo-file-system/legacy';
import { useEffect, useMemo, useState } from 'react';

import type { LyricLine } from '@/api/subsonic';
import {
  getInitialRomajiLines,
  hasJapaneseKanji,
  resolveLyricsRomaji,
  ROMAJI_CACHE_VERSION,
  romajiCacheKey,
  type RomajiCacheStorage,
} from '@/lib/japaneseRomaji';

const ROMAJI_CACHE_DIR =
  (FileSystem.documentDirectory ?? FileSystem.cacheDirectory ?? '') +
  `romaji-cache/${ROMAJI_CACHE_VERSION}/`;

let dirReady = false;

async function ensureCacheDir(): Promise<boolean> {
  if (
    !ROMAJI_CACHE_DIR ||
    ROMAJI_CACHE_DIR === `romaji-cache/${ROMAJI_CACHE_VERSION}/`
  ) {
    return false;
  }
  if (dirReady) return true;
  try {
    await FileSystem.makeDirectoryAsync(ROMAJI_CACHE_DIR, { intermediates: true });
    dirReady = true;
    return true;
  } catch {
    return false;
  }
}

const fileRomajiStorage: RomajiCacheStorage = {
  async get(key) {
    if (!(await ensureCacheDir())) return null;
    try {
      const path = `${ROMAJI_CACHE_DIR}${key}.json`;
      const info = await FileSystem.getInfoAsync(path);
      if (!info.exists) return null;
      return await FileSystem.readAsStringAsync(path);
    } catch {
      return null;
    }
  },
  async set(key, value) {
    if (!(await ensureCacheDir())) return;
    try {
      const path = `${ROMAJI_CACHE_DIR}${key}.json`;
      await FileSystem.writeAsStringAsync(path, value);
    } catch {
      // Best-effort cache persistence.
    }
  },
};

export function useJapaneseRomaji(
  songId: string | undefined,
  lines: readonly LyricLine[] | undefined,
  enabled: boolean,
): (string | undefined)[] {
  const cacheKey = useMemo(() => {
    if (!enabled || !lines || lines.length === 0) return '';
    return romajiCacheKey(
      songId || 'unknown',
      lines.map((l) => l.value),
    );
  }, [enabled, songId, lines]);

  const initial = useMemo(
    () => (enabled && lines && lines.length > 0 ? getInitialRomajiLines(songId, lines) : []),
    [enabled, songId, lines],
  );

  const needsOnline = useMemo(
    () =>
      enabled &&
      !!lines &&
      lines.some((l) => !l.translation && hasJapaneseKanji(l.value)),
    [enabled, lines],
  );

  const [resolved, setResolved] = useState<{
    key: string;
    values: (string | undefined)[];
  } | null>(null);

  useEffect(() => {
    if (!enabled || !lines || lines.length === 0 || !needsOnline || !cacheKey) return;
    let cancelled = false;
    void resolveLyricsRomaji({
      songId,
      lines,
      storage: fileRomajiStorage,
    }).then((values) => {
      if (!cancelled) {
        setResolved({ key: cacheKey, values });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [enabled, songId, lines, needsOnline, cacheKey]);

  if (!enabled || !lines || lines.length === 0) return [];
  if (resolved && resolved.key === cacheKey) return resolved.values;
  return initial;
}
