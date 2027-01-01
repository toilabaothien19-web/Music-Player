/**
 * Who may move the playhead while Audiophile Core owns the USB DAC.
 *
 * A Jellyfin host change (LAN address plus a public HTTPS URL) reloads the
 * current song. That reload used to start expo-audio beside the Rust stream,
 * and the paused player's 500 ms beats then wrote a second `positionSec`.
 * Rust is the only clock for as long as it is the engine.
 */

/** expo-audio status, track changes, foreground refresh and resume-watch. */
export function expoAudioMayUpdateState(audiophileActive: boolean): boolean {
  return !audiophileActive;
}

export type ServerUrlReload =
  | { kind: 'audiophile'; autoplay: boolean; positionSec: number }
  | { kind: 'expo-handoff' }
  | { kind: 'expo-hard' };

/**
 * Changing the server URL while Rust is playing must not open expo-audio.
 * The same song is loaded again through Audiophile Core, at the position it
 * already had. Otherwise a playing song is handed across inside expo-audio,
 * and a paused one is reloaded there.
 */
export function serverUrlReloadPlan(
  audiophileActive: boolean,
  isPlaying: boolean,
  positionSec: number,
): ServerUrlReload {
  if (!expoAudioMayUpdateState(audiophileActive)) {
    const sec = Number.isFinite(positionSec) && positionSec > 0 ? positionSec : 0;
    return { kind: 'audiophile', autoplay: isPlaying, positionSec: sec };
  }
  return isPlaying ? { kind: 'expo-handoff' } : { kind: 'expo-hard' };
}

/**
 * The position to keep after an expo-audio beat. While Audiophile Core is
 * active that beat is ignored, so a second clock cannot replace the one Rust
 * just published.
 */
export function positionAfterExpoBeat(
  audiophileActive: boolean,
  currentSec: number,
  expoSec: number,
): number {
  if (!expoAudioMayUpdateState(audiophileActive)) return currentSec;
  return expoSec;
}
