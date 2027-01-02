/**
 * What is playing, on the user's Discord profile (native module
 * `DiscordPresence`, Android only). It talks to the Discord app on the phone,
 * so nothing here holds an account or a token; off by default.
 *
 * The cover never goes out as a server address with credentials in it, and
 * never as an address Discord's own servers cannot fetch (a Jellyfin box on
 * the LAN, plain `http://`, `file://`). The server's public https link when
 * it has one, otherwise the Cover Art Archive, otherwise iTunes, otherwise
 * Deezer, otherwise none (Discord shows the app's icon).
 */
import { requireOptionalNativeModule } from 'expo-modules-core';
import { Platform } from 'react-native';

import { getPublicAlbumArt } from '@/api/backend';
import { withDeadline } from '@/api/deadline';
import { isManualOffline } from '@/api/netGate';
import type { Song } from '@/api/subsonic';
import { tg } from '@/i18n';
import {
  albumArtMatches,
  artSearchAttempts,
  containsJapaneseScript,
  isPrivateArtUrl,
  itunesSearchUrl,
  planDiscordTimestamps,
  positionAfterCoverLookup,
  trackImageId,
  type ArtQuery,
  type DiscordClockState,
} from '@/lib/discordRpc';
import { useAuthStore } from '@/store/auth';
import { currentSong, usePlayerStore } from '@/store/player';
import { isIncognito } from '@/store/incognito';
import { useSettings } from '@/store/settings';

/**
 * The Resonus application in Discord's developer portal: the name and icon the
 * song is shown under. Public by nature — it ships inside the app, and the
 * application's secret and bot token are a different thing that never comes
 * near this file.
 *
 * It was left empty when the feature landed and never filled in, so everything
 * here stood down and "Show on Discord" was a switch answered by silence, with
 * nothing to reproduce and nothing to report (#369).
 */
const DISCORD_APP_ID = '1578759549442199724';

/**
 * How far the last attempt got, for the line in Settings. `idle` is nothing in
 * flight; the rest are the reasons a switch that is on can still be showing
 * nothing, which is the part that was impossible to see from outside.
 */
export type DiscordStatus = 'idle' | 'noDiscord' | 'connecting' | 'connected' | 'noAnswer';

let status: DiscordStatus = 'idle';
const watchers = new Set<(s: DiscordStatus) => void>();

function setStatus(next: DiscordStatus) {
  if (status === next) return;
  status = next;
  for (const watcher of watchers) watcher(next);
}

export function discordStatus(): DiscordStatus {
  return status;
}

/** Follows the status until the returned function is called. */
export function watchDiscordStatus(fn: (s: DiscordStatus) => void): () => void {
  watchers.add(fn);
  return () => {
    watchers.delete(fn);
  };
}

const native =
  Platform.OS === 'android'
    ? requireOptionalNativeModule<{
        isInstalled: () => boolean;
        setActivity: (appId: string, activity: Record<string, unknown>) => void;
        clear: () => void;
        addListener: (event: string, fn: (payload: { status: string }) => void) => { remove: () => void };
      }>('DiscordPresence')
    : null;

// What the native side got to, as it gets there. Attached once: the module is
// a singleton and the listener outlives any one run of `startDiscordPresence`.
native?.addListener('onStatus', ({ status: value }) => {
  setStatus(value as DiscordStatus);
});

/** Whether this build has the switch: Android, with the native module. */
export function discordPresenceSupported(): boolean {
  return !!native;
}

export function discordInstalled(): boolean {
  try {
    return !!native?.isInstalled();
  } catch {
    return false;
  }
}

/** The server's link, moved onto an https address of the same server Discord can reach. */
function publicServerArt(found: string): string | undefined {
  if (!isPrivateArtUrl(found)) return found;
  const a = useAuthStore.getState().auth;
  const base = (a?.urls ?? (a ? [a.serverUrl] : [])).find((u) => !isPrivateArtUrl(u));
  if (!base) return undefined;
  const origin = /^https:\/\/[^/]+/i.exec(base)?.[0];
  if (!origin) return undefined;
  const moved = found.replace(/^https?:\/\/[^/]+/i, origin);
  return isPrivateArtUrl(moved) ? undefined : moved;
}

/** The song waits for its cover to go up, so nobody is waited for longer. */
const ART_MS = 8000;

/** HEAD existence probes fail fast so slow servers cannot stall presence updates. */
const ART_PROBE_MS = 2500;

/** A miss is remembered briefly so a skip through the library does not re-ask. A hit stays. */
const ART_MISS_TTL_MS = 5 * 60 * 1000;

/** The front cover from MusicBrainz's archive, as the address it finally lands on. */
async function coverArchiveArt(releaseId: string): Promise<string | undefined> {
  return withDeadline(ART_MS, async (signal) => {
    const res = await fetch(
      `https://coverartarchive.org/release/${encodeURIComponent(releaseId)}/front-250`,
      { method: 'HEAD', signal },
    );
    return res.ok && res.url && !isPrivateArtUrl(res.url) ? res.url : undefined;
  });
}

interface CatalogHit {
  artist?: string;
  album?: string;
  image?: string;
}

async function itunesHits(query: ArtQuery, signal: AbortSignal, country?: string): Promise<CatalogHit[]> {
  const res = await fetch(itunesSearchUrl(query.term, country), { signal });
  // Too many questions in a minute is answered 403: asked again another time.
  if (!res.ok) throw new Error(`itunes ${res.status}`);
  const json = (await res.json()) as {
    results?: { artistName?: string; collectionName?: string; artworkUrl100?: string }[];
  };
  return (json.results ?? []).map((r) => ({
    artist: r.artistName,
    album: r.collectionName,
    image: r.artworkUrl100?.replace('100x100bb', '300x300bb'),
  }));
}

async function deezerHits(query: ArtQuery, signal: AbortSignal): Promise<CatalogHit[]> {
  const res = await fetch(
    `https://api.deezer.com/search/album?limit=10&q=${encodeURIComponent(query.term)}`,
    { signal },
  );
  if (!res.ok) throw new Error(`deezer ${res.status}`);
  const json = (await res.json()) as {
    data?: { title?: string; cover_xl?: string; cover_big?: string; artist?: { name?: string } }[];
  };
  return (json.data ?? []).map((r) => ({
    artist: r.artist?.name,
    album: r.title,
    image: r.cover_xl || r.cover_big,
  }));
}

/** iTunes first (the JP store when the name is Japanese), then Deezer. */
async function catalogArt(artist: string, album: string): Promise<string | undefined> {
  const attempts = artSearchAttempts(artist, album);
  if (attempts.length === 0) return undefined;
  const japanese = containsJapaneseScript(`${artist} ${album}`);
  for (const query of attempts) {
    if (japanese) {
      try {
        const hits = await withDeadline(ART_MS, (signal) => itunesHits(query, signal, 'JP'));
        const hit = hits.find((row) => albumArtMatches(query, row) && !!row.image && !isPrivateArtUrl(row.image));
        if (hit?.image) return hit.image;
      } catch {
        // The JP store can refuse; the default store still gets a turn.
      }
    }
    try {
      const hits = await withDeadline(ART_MS, (signal) => itunesHits(query, signal));
      const hit = hits.find((row) => albumArtMatches(query, row) && !!row.image && !isPrivateArtUrl(row.image));
      if (hit?.image) return hit.image;
    } catch {
      // Deezer is the next catalogue.
    }
    try {
      const hits = await withDeadline(ART_MS, (signal) => deezerHits(query, signal));
      const hit = hits.find((row) => albumArtMatches(query, row) && !!row.image && !isPrivateArtUrl(row.image));
      if (hit?.image) return hit.image;
    } catch {
      // This attempt missed. The stripped name, if any, is next.
    }
  }
  return undefined;
}

/** True only for a confirmed missing image. A timeout or a 405 keeps the URL. */
async function artConfirmedMissing(url: string): Promise<boolean> {
  try {
    const res = await withDeadline(ART_PROBE_MS, (signal) => fetch(url, { method: 'HEAD', signal }));
    return res.status === 404 || res.status === 410;
  } catch {
    return false;
  }
}

const artCache = new Map<string, { url: string | null; at: number }>();

/** Discord's limit for an image URL; a longer one is dropped, so the next source gets a go. */
const MAX_IMAGE_URL = 300;

function fits(url: string | undefined): string | undefined {
  return url && !isPrivateArtUrl(url) && url.length <= MAX_IMAGE_URL ? url : undefined;
}

function rememberArt(key: string, url: string | undefined, failed: boolean): void {
  // One that did not answer may the next time: only a real no is remembered.
  if (!url && failed) return;
  artCache.set(key, { url: url ?? null, at: Date.now() });
}

async function coverFor(song: Song): Promise<string | undefined> {
  // A podcast's picture is the publisher's own, public already.
  if (song.coverArt && /^https:\/\//i.test(song.coverArt) && !isPrivateArtUrl(song.coverArt)) {
    return fits(song.coverArt);
  }
  const a = useAuthStore.getState().auth;
  // With the server: some number their albums, and two have a number 12.
  const key = song.albumId
    ? `${a?.serverUrl ?? ''}|${song.albumId}`
    : `${song.artist ?? ''}|${song.album ?? ''}`;
  const trackId = !song.podcastChannelId ? trackImageId(song) : undefined;
  const trackKey = trackId ? `${a?.serverUrl ?? ''}|track:${trackId}` : undefined;
  const cached = artCache.get(key);
  let albumMissFresh = false;
  if (cached) {
    if (cached.url) return cached.url;
    if (Date.now() - cached.at < ART_MISS_TTL_MS) albumMissFresh = true;
    else artCache.delete(key);
  }
  if (trackKey) {
    const cachedTrack = artCache.get(trackKey);
    if (cachedTrack) {
      if (cachedTrack.url) return cachedTrack.url;
      if (Date.now() - cachedTrack.at < ART_MISS_TTL_MS) {
        if (albumMissFresh) return undefined;
      } else {
        artCache.delete(trackKey);
      }
    }
  }
  if (albumMissFresh && !trackKey) return undefined;
  if (isManualOffline()) return undefined;
  let url: string | undefined;
  let fromTrackFallback = false;
  let failed = false;
  const missed = () => {
    failed = true;
    return undefined;
  };
  const artist = song.albumArtists?.[0]?.name ?? song.artist ?? '';
  const album = song.album ?? '';
  let albumMusicBrainzId: string | undefined;
  let checkedAlbum = false;
  if (a && song.albumId && !song.podcastChannelId) {
    if (!albumMissFresh) {
      checkedAlbum = true;
      const found = await getPublicAlbumArt(a, song.albumId).catch(missed);
      albumMusicBrainzId = found?.musicBrainzId;
      url = fits(found?.url ? publicServerArt(found.url) : undefined);
      if (url && (await artConfirmedMissing(url))) url = undefined;
    }
    if (!url && trackId) {
      const track = await getPublicAlbumArt(a, trackId).catch(missed);
      url = fits(track?.url ? publicServerArt(track.url) : undefined);
      if (url && (await artConfirmedMissing(url))) url = undefined;
      if (url) fromTrackFallback = true;
    }
    if (!url && albumMusicBrainzId) {
      url = fits(await coverArchiveArt(albumMusicBrainzId).catch(missed));
    }
  }
  if (!url && !song.podcastChannelId && artist && album) {
    url = fits(await catalogArt(artist, album).catch(missed));
  }
  if (fromTrackFallback && trackKey) {
    rememberArt(trackKey, url, failed);
    // Mark album-level art as missing without poisoning the shared albumId cache with a track cover.
    if (checkedAlbum) rememberArt(key, undefined, failed);
    return url;
  }
  if (!url && trackKey) {
    rememberArt(trackKey, undefined, failed);
  }
  if (!albumMissFresh || url) {
    rememberArt(key, url, failed);
  }
  return url;
}

/**
 * Follows the player until the returned function is called. Sends on a new
 * song, on play and pause, and when the real position drifts from the clock
 * Discord was given (seek, resume, HTTP prebuffer). The position ticking on
 * in time with that clock is not news.
 */
export function startDiscordPresence(): () => void {
  if (!discordPresenceSupported()) return () => {};
  let clock: DiscordClockState | null = null;
  let seq = 0;
  // The song on the profile, and the one waiting out the delay to replace it.
  let shownId: string | null = null;
  let waiting: { id: string; since: number } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  const takeDown = () => {
    if (clock !== null || shownId !== null) {
      clock = null;
      shownId = null;
      seq++;
      native?.clear();
    }
  };

  const update = () => {
    const st = usePlayerStore.getState();
    const song = currentSong(st);
    const {
      discordShowPaused,
      discordStatusDisplay,
      discordCardTitle,
      discordShowPodcasts,
      discordDelaySec,
      discordShowCover,
    } = useSettings.getState();
    const paused = !st.isPlaying;
    // A podcast episode, or a radio station: a stream with no end.
    const notMusic = !!song && (!!song.podcastChannelId || (!!song.url && !song.vod));
    if (!song || (paused && !discordShowPaused) || isIncognito() || (notMusic && !discordShowPodcasts)) {
      takeDown();
      return;
    }
    // A new song waits a few seconds before it is news, so skipping through
    // a list does not send one update per skip. The one on the profile stays
    // until then. A pause, a seek or the same song again go at once.
    if (discordDelaySec > 0 && song.id !== shownId) {
      const now = Date.now();
      if (waiting?.id !== song.id) waiting = { id: song.id, since: now };
      const left = waiting.since + discordDelaySec * 1000 - now;
      if (left > 0) {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          update();
        }, left);
        return;
      }
    }
    waiting = null;
    const now = Date.now();
    const durationMs = Math.max(0, (st.durationSec || song.duration || 0) * 1000);
    const plan = planDiscordTimestamps({
      nowMs: now,
      trackId: song.id,
      positionMs: Math.max(0, st.positionSec * 1000),
      durationMs,
      paused,
      speed: st.speed || 1,
      prev: clock,
    });
    if (!plan.send) {
      if (plan.flushAtMs == null && clock && clock.heldPosMs != null && plan.next.heldPosMs == null) {
        clock = plan.next;
      }
      if (plan.flushAtMs != null && !flushTimer) {
        flushTimer = setTimeout(() => {
          flushTimer = null;
          update();
        }, Math.max(0, plan.flushAtMs - Date.now()));
      }
      return;
    }
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    clock = plan.next;
    shownId = song.id;
    const mine = ++seq;
    const decidedPos = plan.effectivePosMs;
    const decidedPaused = paused;
    const decidedSpeed = st.speed || 1;
    // Paused, there is no clock. Sending an end of "now" filled the bar and
    // read as the song already being over. The line under the title says it
    // instead, and the timestamps are cleared.
    const artist = paused ? [song.artist, tg('Paused')].filter(Boolean).join(' · ') : song.artist;
    const songId = song.id;
    const cover = discordShowCover ? coverFor(song) : Promise.resolve(undefined);
    void cover.then((image) => {
      if (mine !== seq) return;
      // The cover may have taken a few seconds. If this song is still the one
      // playing and it has actually moved, stamp that position — not the one
      // frozen before the lookup. A new track still at 0, or still showing the
      // previous song's held position, keeps the planner's decision.
      const sentAt = Date.now();
      const live = usePlayerStore.getState();
      const posMs = positionAfterCoverLookup({
        songId,
        decidedPosMs: decidedPos,
        liveSongId: currentSong(live)?.id,
        livePosSec: live.positionSec,
        heldPosMs: clock?.trackId === songId ? clock.heldPosMs : null,
      });
      let start: number | undefined;
      let end: number | undefined;
      if (!decidedPaused && durationMs > 0) {
        start = Math.round(sentAt - posMs / decidedSpeed);
        end = Math.round(start + durationMs / decidedSpeed);
        if (!(end > start)) {
          start = undefined;
          end = undefined;
        }
      }
      if (clock && clock.trackId === song.id) {
        clock = { ...clock, startMs: start ?? null, timed: start != null, paused: decidedPaused, sentAtMs: sentAt };
      }
      native?.setActivity(DISCORD_APP_ID, {
        // What comes after "Listening to" on top of the profile card.
        name:
          discordCardTitle === 'song'
            ? song.title
            : discordCardTitle === 'artist'
              ? song.artist || song.title
              : 'Resonus Extended',
        title: song.title,
        artist,
        album: song.album,
        image,
        display: discordStatusDisplay,
        ...(start != null && end != null ? { start, end } : {}),
      });
    });
  };

  update();
  const unsubscribe = usePlayerStore.subscribe(update);
  // Turning incognito on takes the song down there and then, and off puts it up.
  const unsubscribeIncognito = useSettings.subscribe((s, prev) => {
    if (s.incognito !== prev.incognito) update();
  });
  return () => {
    unsubscribe();
    unsubscribeIncognito();
    if (timer) clearTimeout(timer);
    if (flushTimer) clearTimeout(flushTimer);
    seq++;
    if (clock !== null) native?.clear();
  };
}
