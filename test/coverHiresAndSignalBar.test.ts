import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  COVER_HIRES_MAX,
  COVER_HIRES_MIN,
  COVER_HIRES_QUALITY,
  COVER_THUMB_QUALITY,
  jellyfinCoverParams,
  jellyfinCoverQuality,
  playerCoverPixelSize,
  rewriteCoverUrlSize,
  shouldBypassLocalCoverForHires,
} from '@/lib/coverSize';

const ROOT = path.resolve(import.meta.dirname, '..');

function readRel(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

test('playerCoverPixelSize selects crisp 1000/1200/1400 buckets capped at 1400', () => {
  // Galaxy S22 Ultra / high-DPI phones (~360–412 dp @ 3.0–3.5x)
  assert.equal(playerCoverPixelSize(364, 3.0), 1200);
  assert.equal(playerCoverPixelSize(364, 3.5), 1400);
  assert.equal(playerCoverPixelSize(412, 3.0), 1400);
  assert.equal(playerCoverPixelSize(360, 2.625), 1200);
  // Lower-DPI phone
  assert.equal(playerCoverPixelSize(360, 2.0), 1000);
  // Invalid inputs fall back safely within [1000, 1400]
  assert.equal(playerCoverPixelSize(0, 3), 1200);
  assert.equal(playerCoverPixelSize(Number.NaN, Number.NaN), 1200);
  assert.ok(playerCoverPixelSize(500, 4.0) <= COVER_HIRES_MAX);
});

test('jellyfinCoverParams uses maxWidth/maxHeight with quality 92 for hi-res and 90 for thumbnails', () => {
  assert.equal(jellyfinCoverQuality(COVER_HIRES_MIN), COVER_HIRES_QUALITY);
  assert.equal(jellyfinCoverQuality(1200), 92);
  assert.equal(jellyfinCoverQuality(1400), 92);
  assert.equal(jellyfinCoverQuality(600), COVER_THUMB_QUALITY);
  assert.equal(jellyfinCoverQuality(200), 90);

  const hi = jellyfinCoverParams(1200, 'tok-123');
  const thumb = jellyfinCoverParams(600, 'tok-123');
  assert.deepEqual(hi, { maxWidth: 1200, maxHeight: 1200, quality: 92, ApiKey: 'tok-123' });
  assert.deepEqual(thumb, { maxWidth: 600, maxHeight: 600, quality: 90, ApiKey: 'tok-123' });
  assert.notEqual(hi.maxWidth, thumb.maxWidth);
  assert.ok(hi.maxWidth >= 1200 && hi.quality >= 90);
});

test('shouldBypassLocalCoverForHires bypasses downscaled mirror/download covers only online for >= 800px', () => {
  const mirrorUri = 'file:///data/user/0/app/files/library-mirror/covers/prof_abc.jpg';
  const downloadUri = 'file:///data/user/0/app/files/downloads/covers/abc.jpg';
  const localCatalogUri = 'file:///data/user/0/app/files/local-catalog/covers/abc.jpg';

  assert.equal(shouldBypassLocalCoverForHires('album-1', mirrorUri, 1200, false), true);
  assert.equal(shouldBypassLocalCoverForHires('album-1', downloadUri, 1400, false), true);
  assert.equal(shouldBypassLocalCoverForHires('album-1', mirrorUri, 600, false), false);
  assert.equal(shouldBypassLocalCoverForHires('album-1', mirrorUri, 200, false), false);
  assert.equal(shouldBypassLocalCoverForHires('album-1', mirrorUri, undefined, false), false);
  assert.equal(shouldBypassLocalCoverForHires('album-1', mirrorUri, 1200, true), false);
  assert.equal(shouldBypassLocalCoverForHires('file:///direct.jpg', mirrorUri, 1200, false), false);
  assert.equal(shouldBypassLocalCoverForHires('local-1', localCatalogUri, 1200, false), false);
});

test('rewriteCoverUrlSize handles Subsonic size and Jellyfin maxWidth/fillWidth + quality params', () => {
  const sub = 'https://srv/rest/getCoverArt.view?id=al-1&size=1200&u=a';
  assert.equal(
    rewriteCoverUrlSize(sub, 600),
    'https://srv/rest/getCoverArt.view?id=al-1&size=600&u=a',
  );

  const jfMax = 'https://jf/Items/abc/Images/Primary?maxWidth=1200&maxHeight=1200&quality=92&ApiKey=k';
  assert.equal(
    rewriteCoverUrlSize(jfMax, 600),
    'https://jf/Items/abc/Images/Primary?maxWidth=600&maxHeight=600&quality=90&ApiKey=k',
  );
  assert.equal(
    rewriteCoverUrlSize(jfMax, 1400),
    'https://jf/Items/abc/Images/Primary?maxWidth=1400&maxHeight=1400&quality=92&ApiKey=k',
  );

  const jfLegacy = 'https://jf/Items/abc/Images/Primary?fillWidth=600&fillHeight=600&quality=90&ApiKey=k';
  assert.equal(
    rewriteCoverUrlSize(jfLegacy, 1200),
    'https://jf/Items/abc/Images/Primary?fillWidth=1200&fillHeight=1200&quality=92&ApiKey=k',
  );
});

test('API builders, data cache, Cover, and player.tsx keep Now Playing hi-res and thumbnails small', () => {
  const jf = readRel('src/api/jellyfin.ts');
  assert.match(jf, /jellyfinCoverParams\(size,\s*auth\.jfToken\)/);

  const sub = readRel('src/api/subsonic.ts');
  assert.match(sub, /buildUrl\(auth, 'getCoverArt\.view', \{ id, size \}\)/);

  const data = readRel('src/api/data.ts');
  assert.match(data, /shouldBypassLocalCoverForHires\(id, local, _size, !hasServer\)/);

  const cover = readRel('src/components/Cover.tsx');
  assert.match(cover, /placeholderUri\?: string;/);
  assert.match(cover, /const CACHE_SIZES = \[1400, COVER\.full, 1000, COVER\.card, COVER\.thumb, 500, 300, 100\] as const;/);
  assert.match(cover, /placeholder=\{!fallbackToPlaceholder && usablePlaceholder \? \{ uri: usablePlaceholder \} : undefined\}/);

  const player = readRel('src/app/player.tsx');
  assert.match(player, /playerCoverPixelSize\(\s*Math\.max\(screenW - spacing\.xl \* 2, 320\),\s*PixelRatio\.get\(\),\s*\)/);
  assert.match(player, /const thumbCoverOf = \(s\?: Song \| null\) =>\s*s \? songCoverUrl\(s, COVER\.card\) : undefined;/);
  assert.match(player, /const backdropSource = useSettledSource\(\s*background === 'cover' \? thumbCover : undefined,/);
  assert.match(player, /placeholderUri=\{paneThumb\}/);
  assert.match(player, /placeholderUri=\{thumbCover\}/);
  assert.match(player, /uri=\{thumbCover \?\? cover\}\s*size=\{MINI_COVER\}/);

  // List thumbnails and MiniPlayer remain untouched at small sizes.
  const mini = readRel('src/components/MiniPlayer.tsx');
  assert.match(mini, /playbackCoverUrl\(song, COVER\.card\)/);
});

test('AudioSignalBar uses one uniform text style for all 3 segments while keeping PlayerDacStatusPill dot colors', () => {
  const bar = readRel('src/components/AudioSignalBar.tsx');
  assert.doesNotMatch(bar, /outBitPerfect/);
  assert.doesNotMatch(bar, /outWarning/);
  assert.doesNotMatch(bar, /outText/);
  assert.doesNotMatch(bar, /fileText/);
  assert.match(bar, /const summary = ratePart \? `\$\{outLabel\}   \$\{codecPart\}   \$\{ratePart\}` : `\$\{outLabel\}   \$\{codecPart\}`;/);
  assert.match(bar, /<Text style=\{styles\.text\} numberOfLines=\{1\} ellipsizeMode="tail">\s*\{summary\}\s*<\/Text>/);
  // PlayerDacStatusPill status dot colors remain intact.
  assert.match(bar, /#EF4444/);
  assert.match(bar, /#22C55E/);
  assert.match(bar, /#F59E0B/);
});
