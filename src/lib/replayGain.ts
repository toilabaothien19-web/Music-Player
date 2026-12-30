/**
 * Shared ReplayGain calculation for both expo-audio and the Rust audiophile core.
 *
 * Clamps extreme / corrupt tags to safe bounds (`[-18, +12] dB`), handles `auto`
 * (album gain on album playback without shuffle, track gain otherwise), and
 * caps positive gain using the file's peak tag to prevent clipping.
 */
import type { Song } from '@/api/subsonic';
import type { ReplayGainMode } from '@/store/settings';

export const RG_MIN_DB = -18;
export const RG_MAX_DB = 12;
export const RG_PREAMP_SAFE_LIMIT_DB = 12;

export interface ComputedReplayGain {
  /** Linear amplitude multiplier for expo-audio (`[0.05, 4]`). */
  linearFactor: number;
  /** Safe, peak-capped track/album gain in dB for the Rust DSP pipeline. */
  trackDb: number;
  /** Safe preamp offset in dB for the Rust DSP pipeline. */
  preampDb: number;
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(Math.max(v, min), max);
}

export function computeReplayGain(opts: {
  mode: ReplayGainMode;
  preampDb: number;
  song: Pick<Song, 'replayGain'> | null | undefined;
  sourceHref: string | null | undefined;
  shuffle: boolean;
}): ComputedReplayGain {
  const { mode, preampDb, song, sourceHref, shuffle } = opts;
  const rg = song?.replayGain;
  if (mode === 'off' || !rg) {
    return { linearFactor: 1, trackDb: 0, preampDb: 0 };
  }

  const effectiveMode =
    mode === 'auto'
      ? sourceHref?.startsWith('/album/') && !shuffle
        ? 'album'
        : 'track'
      : mode;

  const rawGain =
    effectiveMode === 'album' ? (rg.albumGain ?? rg.trackGain) : (rg.trackGain ?? rg.albumGain);
  if (typeof rawGain !== 'number' || !Number.isFinite(rawGain)) {
    return { linearFactor: 1, trackDb: 0, preampDb: 0 };
  }

  const clampedGain = clamp(rawGain, RG_MIN_DB, RG_MAX_DB);
  const safePreamp = Number.isFinite(preampDb)
    ? clamp(preampDb, -RG_PREAMP_SAFE_LIMIT_DB, RG_PREAMP_SAFE_LIMIT_DB)
    : 0;

  let effectiveTrackDb = clampedGain;
  let targetLinear = Math.pow(10, (clampedGain + safePreamp) / 20);

  const peak =
    effectiveMode === 'album' ? (rg.albumPeak ?? rg.trackPeak) : (rg.trackPeak ?? rg.albumPeak);
  if (typeof peak === 'number' && Number.isFinite(peak) && peak > 0) {
    const peakCap = 1 / peak;
    if (targetLinear > peakCap) {
      targetLinear = peakCap;
      const cappedDb = 20 * Math.log10(peakCap) - safePreamp;
      effectiveTrackDb = clamp(cappedDb, RG_MIN_DB, RG_MAX_DB);
    }
  }

  return {
    linearFactor: clamp(targetLinear, 0.05, 4),
    trackDb: effectiveTrackDb,
    preampDb: safePreamp,
  };
}
