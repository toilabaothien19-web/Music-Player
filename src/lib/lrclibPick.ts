/** What LRCLIB answers for a recording, as far as it is read here. */
export interface LrclibResult {
  syncedLyrics?: string | null;
  plainLyrics?: string | null;
  instrumental?: boolean;
  /** Seconds. */
  duration?: number | null;
}

/** How far apart two lengths can be and still be the same recording. */
const SAME_SEC = 4;

/** A full song this short is not compared against TV-size openings. */
const TV_MIN_SONG_SEC = 90;

/** Last `[mm:ss.xx]` stamp in an LRC body, or null when there is none. */
export function lastLrcTimeSec(synced: string | null | undefined): number | null {
  if (!synced) return null;
  let last: number | null = null;
  const re = /\[(\d+):(\d+(?:\.\d+)?)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(synced))) {
    const t = Number(m[1]) * 60 + Number(m[2]);
    if (Number.isFinite(t)) last = last == null ? t : Math.max(last, t);
  }
  return last;
}

/**
 * A TV-size opening or a lyric file that dies long before the real song.
 * A recording whose duration already matches, and a longer live take, are kept:
 * early stamps in a full-length file are an outro, not a cut.
 */
export function isTvSizeCandidate(candidate: LrclibResult, songDurationSec?: number): boolean {
  if (songDurationSec == null || !Number.isFinite(songDurationSec) || songDurationSec < TV_MIN_SONG_SEC) {
    return false;
  }
  const cand = candidate.duration;
  if (cand != null && Number.isFinite(cand) && cand > 0) {
    if (Math.abs(cand - songDurationSec) <= SAME_SEC) return false;
    if (cand > songDurationSec) return false;
    return songDurationSec - cand > 20 && cand < songDurationSec * 0.72;
  }
  const last = lastLrcTimeSec(candidate.syncedLyrics);
  if (last == null) return false;
  return songDurationSec - last > 20 && last < songDurationSec * 0.72;
}

export function lyricsOf(r: LrclibResult | undefined): string | null {
  if (!r || r.instrumental) return null;
  return r.syncedLyrics?.trim() || r.plainLyrics?.trim() || null;
}

/**
 * The lyrics to take from a search by name, which finds every version of a
 * song. Timed ones only from a recording as long as this one: those of a live
 * take run out of step. From any other, the words alone.
 */
export function pickLyrics(results: LrclibResult[], duration?: number): string | null {
  const usable = results.filter((r) => !isTvSizeCandidate(r, duration));
  if (!duration) return usable.map(lyricsOf).find(Boolean) ?? null;
  const off = (r: LrclibResult) => (r.duration ? Math.abs(r.duration - duration) : Infinity);
  const near = usable.filter((r) => off(r) <= SAME_SEC).sort((a, b) => off(a) - off(b));
  const synced = near.find((r) => !r.instrumental && r.syncedLyrics?.trim());
  if (synced) return lyricsOf(synced);
  for (const r of [...near, ...usable]) {
    if (r.instrumental) continue;
    const words = r.plainLyrics?.trim() || r.syncedLyrics?.replace(/\[[\d:.]+\] ?/g, '').trim();
    if (words) return words;
  }
  return null;
}
