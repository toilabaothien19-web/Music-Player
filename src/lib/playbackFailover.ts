/**
 * Pure helpers for cross-source playback failover across synced servers.
 *
 * Keeps failover matching deterministic and easily unit-tested without React
 * Native or SQLite dependencies.
 */

export interface FailoverServerStatus {
  serverKey: string;
  state: 'idle' | 'syncing' | 'ok' | 'offline' | 'error';
  name?: string;
}

export interface FailoverCandidateSong {
  id: string;
  title: string;
  artist?: string | null;
  duration?: number | null;
}

export interface FailoverMatch<T extends FailoverCandidateSong> {
  song: T;
  serverKey: string;
  matchedBy: 'id' | 'metadata';
}

const MAX_DURATION_DELTA_SEC = 2;

export function normalizeTrackField(raw?: string | null): string {
  if (!raw) return '';
  return raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function statusForServerKey(
  statuses: Record<string, FailoverServerStatus>,
  serverKey: string,
  canonicalize: (key: string) => string,
): FailoverServerStatus | undefined {
  if (!serverKey) return undefined;
  const direct = statuses[serverKey];
  if (direct) return direct;
  const want = canonicalize(serverKey);
  for (const [key, row] of Object.entries(statuses)) {
    if (canonicalize(key) === want) return row;
  }
  return undefined;
}

export function isServerMarkedOffline(
  statuses: Record<string, FailoverServerStatus>,
  serverKey: string,
  canonicalize: (key: string) => string,
): boolean {
  const row = statusForServerKey(statuses, serverKey, canonicalize);
  return row?.state === 'offline' || row?.state === 'error';
}

export function isServerSyncedOnline(
  statuses: Record<string, FailoverServerStatus>,
  serverKey: string,
  canonicalize: (key: string) => string,
  excludedKeys: Set<string>,
): boolean {
  if (!serverKey) return false;
  const canon = canonicalize(serverKey);
  if (excludedKeys.has(canon)) return false;
  const row = statusForServerKey(statuses, serverKey, canonicalize);
  return row?.state === 'ok';
}

function durationCompatible(a?: number | null, b?: number | null): boolean {
  const da = typeof a === 'number' && Number.isFinite(a) && a > 0 ? a : 0;
  const db = typeof b === 'number' && Number.isFinite(b) && b > 0 ? b : 0;
  if (da === 0 || db === 0) return false;
  return Math.abs(da - db) <= MAX_DURATION_DELTA_SEC;
}

/**
 * Finds a matching playable song on a synced online server different from any
 * excluded server key.
 *
 * Priority 1: exact `id` match (same server backend via an alternate profile/URL).
 * Priority 2: normalized `title` + normalized `artist` + `duration` within ±2s.
 */
export function findFailoverMatch<T extends FailoverCandidateSong>(
  target: FailoverCandidateSong,
  candidatesByServer: { serverKey: string; songs: T[] }[],
  excludedServerKeys: Set<string>,
  canonicalize: (key: string) => string,
): FailoverMatch<T> | null {
  const eligible = candidatesByServer.filter(
    (bucket) => bucket.serverKey && !excludedServerKeys.has(canonicalize(bucket.serverKey)),
  );
  if (eligible.length === 0) return null;

  // 1. Exact ID match (e.g. Jellyfin admin/LAN offline -> guest/Public online).
  for (const bucket of eligible) {
    const exact = bucket.songs.find((s) => s.id === target.id);
    if (exact) {
      return { song: exact, serverKey: bucket.serverKey, matchedBy: 'id' };
    }
  }

  // 2. Normalized title + artist + duration (±2s) across different servers.
  const wantTitle = normalizeTrackField(target.title);
  const wantArtist = normalizeTrackField(target.artist);
  if (!wantTitle || !wantArtist) return null;

  for (const bucket of eligible) {
    const metaMatch = bucket.songs.find(
      (s) =>
        normalizeTrackField(s.title) === wantTitle &&
        normalizeTrackField(s.artist) === wantArtist &&
        durationCompatible(target.duration, s.duration),
    );
    if (metaMatch) {
      return { song: metaMatch, serverKey: bucket.serverKey, matchedBy: 'metadata' };
    }
  }

  return null;
}
