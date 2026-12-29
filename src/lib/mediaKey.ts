/**
 * Collision-free storage keys for downloads and song cache across multiple
 * servers. Single-server and primary-server songs keep their bare `song.id`
 * so existing installs remain 100% backwards compatible.
 */

import { canonicalServerKey, sameServerKey } from '@/lib/profileIdentity';

/** Short deterministic FNV-1a 32-bit hex hash (pure JS, works in Node tests). */
export function shortScopeHash(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Key under which a song's downloaded/cached file is indexed in memory.
 *
 * - Primary server (or untagged single-server song) -> `songId` (unchanged).
 * - Secondary server -> `<hash(serverKey)>:<songId>`.
 */
export function storageSongKey(
  songId: string,
  serverKey?: string,
  primaryServerKey?: string,
): string {
  if (!serverKey || !primaryServerKey || sameServerKey(serverKey, primaryServerKey)) {
    return songId;
  }
  return `${shortScopeHash(canonicalServerKey(serverKey))}:${songId}`;
}

/**
 * Looks up a song entry in a `files` / `entries` map using its collision-free
 * key, falling back to bare `songId` only for primary/untagged songs.
 */
export function lookupBySong<T>(
  map: Record<string, T>,
  song: { id: string; _serverKey?: string },
  primaryServerKey?: string,
): T | undefined {
  const key = storageSongKey(song.id, song._serverKey, primaryServerKey);
  if (key in map) return map[key];
  if (!song._serverKey || !primaryServerKey || sameServerKey(song._serverKey, primaryServerKey)) {
    return map[song.id];
  }
  return undefined;
}
