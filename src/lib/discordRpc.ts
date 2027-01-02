/**
 * Pure Discord Rich Presence decisions: the progress clock and whether a cover
 * URL can be fetched by Discord's own servers. No native module, no network.
 *
 * The player store still holds the previous track's position for a moment
 * after the id changes. Using that number as the new track's elapsed time
 * paints the bar in the middle, and if it is past the new duration the end
 * timestamp is already in the past, so Discord reports the song finished.
 */

/** A clock this far from the real position is a seek, a stall, or prebuffer. */
export const DISCORD_DRIFT_MS = 2500;

/**
 * Discord's gateway drops presence updates sent in a burst. Drift and seek
 * corrections wait out this gap; a track change or pause still goes at once,
 * and the newest correction is what gets flushed when the gap ends.
 */
export const DISCORD_RESYNC_GAP_MS = 1600;

/**
 * After a track change, Rust's 250 ms emitter may deliver one last stale tick
 * slightly past the previous song's position before resetting to 0.
 */
export const DISCORD_HELD_DRIFT_MS = 1500;
const DISCORD_HOLD_WINDOW_MS = 5000;

function isHeldStalePosition(
  storedPos: number,
  heldPosMs: number | null,
  elapsedSinceSentMs: number,
): boolean {
  if (heldPosMs == null || heldPosMs <= 0) return false;
  if (storedPos === heldPosMs) return true;
  return (
    elapsedSinceSentMs < DISCORD_HOLD_WINDOW_MS &&
    storedPos >= heldPosMs - 50 &&
    storedPos <= heldPosMs + DISCORD_HELD_DRIFT_MS
  );
}

export interface DiscordClockState {
  trackId: string | null;
  /** `timestamps.start` last handed to Discord, when one was sent. */
  startMs: number | null;
  paused: boolean;
  /** The last payload had an end, so the bar is on screen. */
  timed: boolean;
  sentAtMs: number;
  /**
   * Store position at the moment this track was adopted. Until a *different*
   * reading arrives, that number is still the previous song and must not be
   * used as a seek.
   */
  heldPosMs: number | null;
}

export interface DiscordClockInput {
  nowMs: number;
  trackId: string;
  /**
   * Position in the player store, in milliseconds. On a track change this can
   * still be the previous song's position.
   */
  positionMs: number;
  durationMs: number;
  paused: boolean;
  /** Playback rate. 1 when unset. The bar is wall-clock time, so this scales it. */
  speed?: number;
  prev: DiscordClockState | null;
}

export interface DiscordClockResult {
  /** Send a SET_ACTIVITY now. */
  send: boolean;
  /** A throttled correction should be sent at this Unix ms. The latest state wins. */
  flushAtMs?: number;
  /** Position the clock was built from, after the track-change reset. */
  effectivePosMs: number;
  /** Omitted while paused or while the duration is not known yet. */
  start?: number;
  end?: number;
  next: DiscordClockState;
}

function playbackSpeed(speed: number | undefined): number {
  return speed != null && Number.isFinite(speed) && speed > 0 ? speed : 1;
}

function knownDuration(durationMs: number): number {
  return Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
}

/**
 * Where the Discord bar should sit.
 *
 * A new track always starts at 0, even when `positionMs` is still the previous
 * song. A position past the duration is rejected too: that end timestamp would
 * already have passed. Pause sends no timestamps, so Discord stops counting.
 */
export function planDiscordTimestamps(input: DiscordClockInput): DiscordClockResult {
  const speed = playbackSpeed(input.speed);
  const prev = input.prev;
  const trackChanged = !prev || prev.trackId !== input.trackId;
  const durationMs = knownDuration(input.durationMs);
  const storedPos = Number.isFinite(input.positionMs) ? Math.max(0, input.positionMs) : 0;

  // A new id does not own the position still in the store. Keep ignoring that
  // stale reading (including a brief forward tick from Rust's emitter) until
  // the player resets or moves clearly away from it.
  const holding =
    trackChanged ||
    (!!prev && isHeldStalePosition(storedPos, prev.heldPosMs, input.nowMs - prev.sentAtMs));
  let effectivePosMs = holding ? 0 : storedPos;
  if (durationMs > 0 && effectivePosMs > durationMs) effectivePosMs = 0;
  const heldPosMs = holding
    ? trackChanged
      ? storedPos > 0
        ? storedPos
        : null
      : prev?.heldPosMs ?? (storedPos > 0 ? storedPos : null)
    : null;

  const pauseChanged = !!prev && prev.paused !== input.paused;
  let drifted = false;
  if (!holding && !trackChanged && !input.paused && prev && !prev.paused && prev.startMs != null) {
    // At 1× this is `now - sentStart`, the elapsed time Discord is showing.
    const expectedPosMs = (input.nowMs - prev.startMs) * speed;
    if (Math.abs(storedPos - expectedPosMs) > DISCORD_DRIFT_MS) {
      drifted = true;
      effectivePosMs = durationMs > 0 && storedPos > durationMs ? 0 : storedPos;
    }
  }
  const gainedDuration = !!prev && !prev.timed && !input.paused && durationMs > 0;
  const need = !prev || trackChanged || pauseChanged || drifted || gainedDuration;

  const window = activityWindow(input.nowMs, effectivePosMs, durationMs, input.paused, speed);
  const next: DiscordClockState = {
    trackId: input.trackId,
    startMs: window.start ?? null,
    paused: input.paused,
    timed: window.start != null,
    sentAtMs: input.nowMs,
    heldPosMs,
  };

  if (!need) {
    const nextState =
      !holding && prev && prev.heldPosMs != null
        ? { ...prev, heldPosMs: null }
        : (prev as DiscordClockState);
    return { send: false, effectivePosMs, next: nextState };
  }

  // Track changes and pause/resume must not wait: the bar would keep the old
  // song's clock. Seek and prebuffer corrections share the rate-limit gap.
  const throttled =
    !!prev && !trackChanged && !pauseChanged && input.nowMs - prev.sentAtMs < DISCORD_RESYNC_GAP_MS;
  if (throttled) {
    return {
      send: false,
      flushAtMs: prev.sentAtMs + DISCORD_RESYNC_GAP_MS,
      effectivePosMs,
      start: window.start,
      end: window.end,
      next: prev,
    };
  }

  return { send: true, effectivePosMs, start: window.start, end: window.end, next };
}

/** Unix-ms `timestamps.start` / `timestamps.end`, or neither when the bar should be off. */
function activityWindow(
  nowMs: number,
  positionMs: number,
  durationMs: number,
  paused: boolean,
  speed: number,
): { start?: number; end?: number } {
  if (paused || durationMs <= 0) return {};
  const start = Math.round(nowMs - positionMs / speed);
  const end = Math.round(start + durationMs / speed);
  if (!(end > start)) return {};
  return { start, end };
}

export interface ArtQuery {
  artist: string;
  album: string;
  term: string;
}

/**
 * Discord downloads `large_image` from its own servers. A phone on the LAN can
 * open `http://192.168.1.106:8096/...`; Discord cannot. `http://`, `file://`,
 * loopback, link-local names and private ranges all count.
 */
export function isPrivateArtUrl(url: string | null | undefined): boolean {
  if (!url) return true;
  const trimmed = url.trim();
  if (!trimmed || /^file:/i.test(trimmed)) return true;
  if (!/^https:\/\//i.test(trimmed)) return true;
  let host: string;
  try {
    host = new URL(trimmed).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return true;
  }
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.lan') || host.endsWith('.home')) {
    return true;
  }
  if (host.endsWith('.ts.net') || host.endsWith('.internal') || host.endsWith('.home.arpa')) return true;
  if (/^127\./.test(host) || host === '0.0.0.0' || host === '::1') return true;
  if (/^10\./.test(host) || /^192\.168\./.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)) return true;
  if (/^(169\.254\.|fe80:|fc|fd)/i.test(host)) return true;
  return false;
}

const DECORATION =
  /\b(?:expanded edition|deluxe edition|super deluxe|deluxe|remaster(?:ed)?|original motion picture soundtrack|motion picture soundtrack|original soundtrack|soundtrack|instrumental|anniversary edition|special edition|bonus track(?:s)?)\b/gi;

/** Album and artist text with edition, soundtrack and feat. tags taken off. */
export function stripAlbumDecorations(name: string): string {
  let s = name.replace(/[([{]\s*(?:feat|ft|featuring)\.?\s[^)\]}]*[)\]}]/gi, ' ');
  s = s.replace(/\s+-\s+(?:single|ep)$/i, ' ');
  s = s.replace(/[([{][^)\]}]*[)\]}]/g, (group) =>
    /deluxe|remaster|soundtrack|instrumental|expanded|anniversary|special edition|bonus/i.test(group) ? ' ' : group,
  );
  s = s.replace(DECORATION, ' ');
  s = s.replace(/[()[\]{}]/g, ' ');
  return s
    .replace(/\s+/g, ' ')
    .replace(/[\s:;,\-–—]+$/g, '')
    .trim();
}

function fold(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * Search strings for a public cover. The raw artist and album go first; a
 * second pass drops "Deluxe", "Remastered", "Original Motion Picture
 * Soundtrack", "[Instrumental]" and "(feat. …)" when that actually changes
 * the text. Same catalogue row is not asked twice.
 */
export function artSearchAttempts(artist: string, album: string): ArtQuery[] {
  const rawArtist = artist.trim();
  const rawAlbum = album.trim();
  const out: ArtQuery[] = [];
  const push = (nextArtist: string, nextAlbum: string) => {
    const aa = nextArtist.trim();
    const bb = nextAlbum.trim();
    const term = `${aa} ${bb}`.trim().replace(/\s+/g, ' ');
    if (!aa || !bb) return;
    if (out.some((q) => q.term.toLowerCase() === term.toLowerCase())) return;
    out.push({ artist: aa, album: bb, term });
  };
  push(rawArtist, rawAlbum);
  const strippedArtist = stripAlbumDecorations(rawArtist);
  const strippedAlbum = stripAlbumDecorations(rawAlbum);
  push(strippedArtist || rawArtist, strippedAlbum);
  return out;
}

export function albumArtMatches(
  query: { artist: string; album: string },
  hit: { artist?: string; album?: string },
): boolean {
  const wantArtist = fold(stripAlbumDecorations(query.artist));
  const gotArtist = fold(stripAlbumDecorations(hit.artist ?? ''));
  const wantAlbum = fold(stripAlbumDecorations(query.album));
  const gotAlbum = fold(stripAlbumDecorations(hit.album ?? ''));
  if (!wantArtist || !gotArtist || !wantAlbum || !gotAlbum) return false;
  if (wantAlbum.length < 2 || gotAlbum.length < 2) return false;
  const artistOk =
    wantArtist === gotArtist || gotArtist.includes(wantArtist) || wantArtist.includes(gotArtist);
  return artistOk && wantAlbum === gotAlbum;
}

export interface CoverLookupPlan {
  /** The URL is already one Discord can fetch. */
  needsPublicSearch: boolean;
  directUrl?: string;
  attempts: ArtQuery[];
}

/** Private and plain-http covers are not sent. They go through the public catalogue instead. */
export function planCoverLookup(input: {
  coverUrl?: string | null;
  artist: string;
  album: string;
}): CoverLookupPlan {
  const url = input.coverUrl?.trim();
  if (url && !isPrivateArtUrl(url)) {
    return { needsPublicSearch: false, directUrl: url, attempts: [] };
  }
  return { needsPublicSearch: true, attempts: artSearchAttempts(input.artist, input.album) };
}

/**
 * Position to stamp once the cover lookup returns.
 *
 * The lookup takes about two seconds. If this is still the same song and the
 * player has moved, use that fresher position. A brand-new track whose store
 * position is still 0, or still the previous song's held reading, stays on the
 * position the planner already decided (usually 0).
 */
export function positionAfterCoverLookup(input: {
  songId: string;
  decidedPosMs: number;
  liveSongId?: string | null;
  livePosSec: number;
  heldPosMs?: number | null;
}): number {
  if (input.liveSongId !== input.songId) return input.decidedPosMs;
  if (!Number.isFinite(input.livePosSec) || input.livePosSec <= 0) return input.decidedPosMs;
  const liveMs = input.livePosSec * 1000;
  if (
    input.heldPosMs != null &&
    input.heldPosMs > 0 &&
    liveMs >= input.heldPosMs - 50 &&
    liveMs <= input.heldPosMs + DISCORD_HELD_DRIFT_MS
  ) {
    return input.decidedPosMs;
  }
  return liveMs;
}

const JAPANESE_SCRIPT = /[\u3040-\u30ff\u3400-\u9fff]/;

export function containsJapaneseScript(text: string): boolean {
  return JAPANESE_SCRIPT.test(text);
}

/** iTunes Search API. `country=JP` is added for names written in Japanese. */
export function itunesSearchUrl(term: string, country?: string): string {
  const countryQs = country ? `&country=${encodeURIComponent(country)}` : '';
  return `https://itunes.apple.com/search?entity=album&limit=10${countryQs}&term=${encodeURIComponent(term)}`;
}

/**
 * Jellyfin item id for a track image when the album image is missing.
 * An http cover is already a URL, not an id. The album id itself is not a
 * second try.
 */
export function trackImageId(song: {
  id?: string | null;
  albumId?: string | null;
  coverArt?: string | null;
}): string | undefined {
  const albumId = song.albumId?.trim() || undefined;
  const cover = song.coverArt?.trim();
  if (cover && !/^https?:/i.test(cover) && cover !== albumId) return cover;
  const id = song.id?.trim();
  if (id && id !== albumId) return id;
  return undefined;
}
