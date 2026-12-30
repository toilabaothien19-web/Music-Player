/**
 * Lyrics validation and priority scoring so corrupt or whitespace-only tags
 * never override valid `.lrc` / enhanced lyrics from disk or server.
 *
 * Pure TypeScript (no Expo / React Native imports) for offline unit testing.
 */
import type { SongLyrics } from '@/api/subsonic';

const MEANINGFUL_TEXT_RE = /[\p{L}\p{N}]/u;

/** True when `lyrics` holds at least one line with real, non-corrupt text. */
export function isValidLyrics(lyrics: SongLyrics | null | undefined): lyrics is SongLyrics {
  if (!lyrics || !Array.isArray(lyrics.lines) || lyrics.lines.length === 0) return false;
  let meaningful = 0;
  for (const line of lyrics.lines) {
    const value = typeof line?.value === 'string' ? line.value : '';
    if (!value.trim()) continue;
    // Skip lines that are purely Unicode replacement chars or control garbage.
    const cleaned = value.replace(/\uFFFD/g, '').trim();
    if (cleaned && MEANINGFUL_TEXT_RE.test(cleaned)) {
      meaningful++;
    }
  }
  return meaningful > 0;
}

/**
 * Priority ranking:
 * - `3`: Enhanced LRC / TTML / server cue words (word-by-word timing)
 * - `2`: Synced line-level LRC
 * - `1`: Plain unsynced text
 * - `0`: Empty / whitespace / corrupt
 */
export function lyricsPriorityScore(lyrics: SongLyrics | null | undefined): number {
  if (!isValidLyrics(lyrics)) return 0;
  if (lyrics.synced && lyrics.lines.some((l) => l.words && l.words.length > 0)) return 3;
  if (lyrics.synced) return 2;
  return 1;
}

/** Picks the highest-scoring valid lyrics candidate (first wins ties). */
export function pickBestLyrics(
  candidates: readonly (SongLyrics | null | undefined)[],
): SongLyrics | null {
  let best: SongLyrics | null = null;
  let bestScore = 0;
  for (const cand of candidates) {
    const score = lyricsPriorityScore(cand);
    if (score > bestScore && cand) {
      best = cand;
      bestScore = score;
    }
  }
  return best;
}
