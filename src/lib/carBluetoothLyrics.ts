/**
 * Pure helper for Car Bluetooth Lyrics (AVRCP MediaSession metadata override).
 *
 * When enabled and actively playing a track with synced lyrics, swaps the
 * MediaSession title to the current lyric line (stripped of `v1:`/`v2:`/`bg:`
 * voice prefixes) and artist to `Song — Artist`. Deduplicates identical lines
 * and restores the original track metadata immediately on pause, stop, empty
 * instrumental gaps, track changes without synced lyrics, or toggling off.
 */
import type { SongLyrics } from '@/api/backend';
import { stripVoicePrefix } from '@/lib/lyricWords';

export interface CarLyricsMetadata {
  title: string;
  artist: string;
}

export interface CarLyricsInput {
  enabled: boolean;
  isPlaying: boolean;
  song: { id: string; title?: string; artist?: string } | null | undefined;
  lyrics: SongLyrics | null | undefined;
  positionSec: number;
}

export interface CarLyricsResolution {
  changed: boolean;
  override: CarLyricsMetadata | null;
  restored: boolean;
}

/**
 * Returns the active synced lyric line (cleaned of voice prefixes) at
 * `positionSec`, or `null` when lyrics are unsynced, empty, or before the
 * first timed line.
 */
export function findActiveSyncedLyricLine(
  lyrics: SongLyrics | null | undefined,
  positionSec: number,
): string | null {
  if (!lyrics?.synced || !lyrics.lines.length) return null;
  const posMs = Math.max(0, positionSec) * 1000;
  let activeText: string | null = null;
  for (const line of lyrics.lines) {
    if (typeof line.start !== 'number') continue;
    if (line.start <= posMs) {
      activeText = line.value;
    } else {
      break;
    }
  }
  if (!activeText) return null;
  const cleaned = stripVoicePrefix(activeText).value.trim();
  return cleaned.length > 0 ? cleaned : null;
}

export function formatCarBluetoothMetadata(
  song: { title?: string; artist?: string },
  lyricLine: string,
): CarLyricsMetadata {
  const title = song.title?.trim() ?? '';
  const artist = song.artist?.trim() ?? '';
  const combinedArtist = title && artist ? `${title} — ${artist}` : title || artist;
  return {
    title: lyricLine,
    artist: combinedArtist,
  };
}

export function createCarLyricsTracker() {
  let lastKey: string | null = null;

  return {
    resolve(input: CarLyricsInput): CarLyricsResolution {
      const { enabled, isPlaying, song, lyrics, positionSec } = input;
      if (!enabled || !isPlaying || !song) {
        if (lastKey !== null) {
          lastKey = null;
          return { changed: true, override: null, restored: true };
        }
        return { changed: false, override: null, restored: false };
      }

      const line = findActiveSyncedLyricLine(lyrics, positionSec);
      if (!line) {
        if (lastKey !== null) {
          lastKey = null;
          return { changed: true, override: null, restored: true };
        }
        return { changed: false, override: null, restored: false };
      }

      const override = formatCarBluetoothMetadata(song, line);
      const key = `${song.id}|${override.title}|${override.artist}`;
      if (key === lastKey) {
        return { changed: false, override, restored: false };
      }
      lastKey = key;
      return { changed: true, override, restored: false };
    },
    reset() {
      lastKey = null;
    },
  };
}
