/**
 * Pure cover-art sizing, Jellyfin query parameter, and hi-res cache-bypass helpers.
 *
 * Kept free of React Native / Expo imports so Node unit tests can import them directly.
 */

export const COVER_HIRES_MIN = 800;
export const COVER_HIRES_MAX = 1400;
export const COVER_HIRES_QUALITY = 92;
export const COVER_THUMB_QUALITY = 90;

/**
 * Picks a quantized pixel bucket (`1000` / `1200` / `1400`) for the full-screen
 * Now Playing cover based on its rendered dp width and device pixel ratio.
 */
export function playerCoverPixelSize(widthDp: number, pixelRatio = 3): 1000 | 1200 | 1400 {
  const safeW = Number.isFinite(widthDp) && widthDp > 0 ? widthDp : 360;
  const safeRatio = Number.isFinite(pixelRatio) && pixelRatio > 0 ? pixelRatio : 3;
  const targetPx = Math.round(safeW * safeRatio);
  if (targetPx > 1200) return 1400;
  if (targetPx > 1000) return 1200;
  return safeRatio >= 2.5 ? 1200 : 1000;
}

/**
 * Returns JPEG quality for Jellyfin `/Images/Primary` requests:
 * `92` for hi-res Now Playing covers (`>= 800 px`), `90` for smaller thumbnails.
 */
export function jellyfinCoverQuality(size: number): number {
  return size >= COVER_HIRES_MIN ? COVER_HIRES_QUALITY : COVER_THUMB_QUALITY;
}

/**
 * Builds query parameters for Jellyfin `/Items/{id}/Images/Primary` using
 * `maxWidth` / `maxHeight` (distinct from legacy `fillWidth` / `fillHeight`
 * thumbnail keys) without clamping hi-res sizes down to 500–600 px.
 */
export function jellyfinCoverParams(
  size: number,
  apiKey?: string,
): { maxWidth: number; maxHeight: number; quality: number; ApiKey: string | undefined } {
  return {
    maxWidth: size,
    maxHeight: size,
    quality: jellyfinCoverQuality(size),
    ApiKey: apiKey,
  };
}

/**
 * Returns `true` when an online hi-res cover request (`size >= 800`) should
 * skip a local downscaled mirror/download copy (`600 px`) and fetch the sharp
 * image from the server instead.
 *
 * Offline requests, direct `file://` IDs, and local-library catalog covers
 * (`local-catalog/`) always keep using the local file.
 */
export function shouldBypassLocalCoverForHires(
  id: string,
  localUri: string,
  size: number | undefined,
  offline: boolean,
): boolean {
  if (offline || !size || size < COVER_HIRES_MIN) return false;
  if (id.startsWith('file://')) return false;
  if (localUri.includes('/local-catalog/')) return false;
  return true;
}

/**
 * Rewrites size and quality query parameters across Subsonic (`size=`) and
 * Jellyfin (`maxWidth=`/`maxHeight=`/`fillWidth=`/`fillHeight=`, `quality=`) URLs.
 */
export function rewriteCoverUrlSize(url: string, size: number): string {
  const nextQuality = jellyfinCoverQuality(size);
  return url
    .replace(/([?&](?:size|fillWidth|fillHeight|maxWidth|maxHeight)=)\d+/g, `$1${size}`)
    .replace(/([?&]quality=)\d+/g, `$1${nextQuality}`);
}
