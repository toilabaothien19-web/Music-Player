/**
 * Cross-server artist deduplication and grouping.
 *
 * When two or more servers are active, artists sharing the same normalized
 * name (case-insensitive, trimmed, collapsed whitespace) collapse into a
 * single row while remembering every backing `(serverKey, artistId)` source so
 * opening the artist page merges albums across all matching servers.
 */
import type { Artist } from '@/api/subsonic';

export interface ArtistSourceRef {
  id: string;
  serverKey: string;
}

const mergedSources = new Map<string, ArtistSourceRef[]>();

/** Case-insensitive, trimmed, whitespace-collapsed artist name key. */
export function normalizeArtistName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function getMergedArtistSources(artistId: string): ArtistSourceRef[] | undefined {
  return mergedSources.get(artistId);
}

export function clearMergedArtistSources(): void {
  mergedSources.clear();
}

/**
 * Merges artists with identical normalized names across multiple servers.
 * Leaves single-server arrays untouched.
 */
export function mergeArtistsAcrossServers(artists: Artist[]): Artist[] {
  const serverKeys = new Set<string>();
  for (const a of artists) {
    if (a._serverKey) serverKeys.add(a._serverKey);
  }
  if (serverKeys.size <= 1) return artists;

  const groups = new Map<string, Artist[]>();
  for (const artist of artists) {
    const norm = normalizeArtistName(artist.name || artist.id);
    const list = groups.get(norm);
    if (list) list.push(artist);
    else groups.set(norm, [artist]);
  }

  const out: Artist[] = [];
  for (const members of groups.values()) {
    if (members.length === 1) {
      const only = members[0];
      if (only._serverKey) {
        mergedSources.set(only.id, [{ id: only.id, serverKey: only._serverKey }]);
      }
      out.push(only);
      continue;
    }
    // Prefer an entry with artwork; fall back to the first member.
    const primary = members.find((m) => !!m.coverArt) ?? members[0];
    const refs: ArtistSourceRef[] = [];
    const seenRef = new Set<string>();
    let totalAlbums = 0;
    let hasAlbumCount = false;

    for (const m of members) {
      const key = m._serverKey ?? '';
      const refKey = `${key}|${m.id}`;
      if (key && !seenRef.has(refKey)) {
        seenRef.add(refKey);
        refs.push({ id: m.id, serverKey: key });
      }
      if (typeof m.albumCount === 'number') {
        totalAlbums += m.albumCount;
        hasAlbumCount = true;
      }
    }

    if (refs.length > 0) {
      mergedSources.set(primary.id, refs);
    }

    out.push({
      ...primary,
      ...(hasAlbumCount ? { albumCount: totalAlbums } : {}),
      _mergedSources: refs.length > 1 ? refs : undefined,
    });
  }

  return out;
}
