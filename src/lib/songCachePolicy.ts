/**
 * Pure cache policy and concurrency helpers for the rolling song cache (#180).
 *
 * Kept free of React Native and Expo imports so the eviction, quality, and
 * atomic write rules can be unit-tested offline.
 */

export type CacheQuality = 'lossless' | 'transcoded';

export interface CachePolicyEntry {
  uri: string;
  bytes: number;
  /** Transcode bitrate it was fetched at; absent or 0 for the original file. */
  bitRate?: number;
  playedAt: number;
  /** Pinned entries stay in cache and are excluded from LRU eviction. */
  pinned?: boolean;
  /** Explicit quality tier so transcoded copies never masquerade as lossless. */
  quality?: CacheQuality;
  /** Codec identifier (e.g. `flac`, `opus`, `mp3`). */
  codec?: string;
}

/** Classifies a cached file tier from the requested transcode bitrate. */
export function classifyCacheQuality(bitRate?: number): CacheQuality {
  return bitRate && bitRate > 0 ? 'transcoded' : 'lossless';
}

/**
 * Decides whether a newly downloaded copy may overwrite an existing cache entry.
 * A transcoded copy must never downgrade a lossless entry; a lossless copy may
 * upgrade an existing transcoded entry.
 */
export function shouldAcceptIncomingCache(
  existing: CachePolicyEntry | undefined,
  incomingQuality: CacheQuality,
): boolean {
  if (!existing) return true;
  const existingQuality = existing.quality ?? classifyCacheQuality(existing.bitRate);
  if (existingQuality === 'lossless' && incomingQuality === 'transcoded') return false;
  if (existingQuality === 'transcoded' && incomingQuality === 'lossless') return true;
  return false;
}

/**
 * Decides whether a cached file is suitable to play for the current request.
 *
 * - Offline / fallback (`alwaysOffline`): always reuse whatever is on disk.
 * - `lossless` entries: always suitable.
 * - `transcoded` entries: never used by the Rust audiophile engine, never used
 *   when requesting Original (`wantedBitRate <= 0`, e.g. Wi-Fi), and otherwise
 *   only when its bitrate meets or exceeds `wantedBitRate`.
 */
export function canServeCachedEntry(
  entry: CachePolicyEntry | undefined,
  wantedBitRate: number,
  alwaysOffline: boolean,
  audiophileEngine: boolean,
): boolean {
  if (!entry) return false;
  if (alwaysOffline) return true;
  const quality = entry.quality ?? classifyCacheQuality(entry.bitRate);
  if (quality === 'lossless') return true;
  if (audiophileEngine) return false;
  if (wantedBitRate <= 0) return false;
  return (entry.bitRate ?? 0) >= wantedBitRate;
}

/**
 * Returns the IDs to evict (oldest `playedAt` first) to bring total cache
 * bytes down to `limitBytes`. Pinned and protected IDs are never evicted.
 */
export function planCacheEviction(
  entries: Record<string, CachePolicyEntry>,
  limitBytes: number,
  protectedIds: ReadonlySet<string>,
): string[] {
  let total = 0;
  for (const id in entries) total += entries[id].bytes;
  if (total <= limitBytes) return [];

  const drop: string[] = [];
  const oldest = Object.entries(entries)
    .filter(([id, entry]) => !entry.pinned && !protectedIds.has(id))
    .sort((a, b) => a[1].playedAt - b[1].playedAt);

  for (const [id, entry] of oldest) {
    if (total <= limitBytes) break;
    drop.push(id);
    total -= entry.bytes;
  }
  return drop;
}

/** FIFO async mutex so cache eviction, writes, pinning, and removals never race. */
export function createSerialQueue(): { enqueue: <T>(fn: () => Promise<T>) => Promise<T> } {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    enqueue<T>(fn: () => Promise<T>): Promise<T> {
      const next = tail.then(fn, fn);
      tail = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
  };
}

/**
 * Atomically downloads to `tempUri` (`*.part`), verifies HTTP 200, non-error
 * headers, and byte count, then moves to `destUri` and invokes `onCommit`.
 * On any failure or rejected `beforeCommit`, `tempUri` is deleted and
 * `destUri` / DB state are left untouched.
 */
export async function atomicDownloadToCache(opts: {
  tempUri: string;
  destUri: string;
  download: (
    toUri: string,
  ) => Promise<{ status: number; expectedBytes: number; isErrorBody: boolean }>;
  statSize: (uri: string) => Promise<number>;
  move: (from: string, to: string) => Promise<void>;
  remove: (uri: string) => Promise<void>;
  beforeCommit?: () => Promise<boolean>;
  onCommit: (bytes: number) => Promise<void>;
}): Promise<boolean> {
  const { tempUri, destUri, download, statSize, move, remove, beforeCommit, onCommit } = opts;
  try {
    const res = await download(tempUri);
    if (res.status !== 200 || res.isErrorBody) {
      throw new Error(`HTTP ${res.status}`);
    }
    const bytes = await statSize(tempUri);
    const expected = res.expectedBytes > 0 ? res.expectedBytes : 0;
    if (bytes <= 0 || bytes < expected) {
      throw new Error('short');
    }
    if (beforeCommit && !(await beforeCommit())) {
      await remove(tempUri).catch(() => {});
      return false;
    }
    await remove(destUri).catch(() => {});
    await move(tempUri, destUri);
    await onCommit(bytes);
    return true;
  } catch {
    await remove(tempUri).catch(() => {});
    return false;
  }
}
