import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { SongLyrics } from '@/api/backend';
import {
  createCarLyricsTracker,
  findActiveSyncedLyricLine,
  formatCarBluetoothMetadata,
} from '@/lib/carBluetoothLyrics';

const SAMPLE_LYRICS: SongLyrics = {
  synced: true,
  lines: [
    { start: 1000, value: 'v1: First line' },
    { start: 5000, value: 'v2: Second line' },
    { start: 9000, value: '[bg: Backing echo]' },
    { start: 12000, value: '   ' },
    { start: 15000, value: 'Final line' },
  ],
};

const SONG = { id: 's1', title: 'Midnight Drive', artist: 'The Echoes' };

describe('findActiveSyncedLyricLine', () => {
  it('returns null for unsynced or empty lyrics', () => {
    assert.equal(findActiveSyncedLyricLine(null, 5), null);
    assert.equal(findActiveSyncedLyricLine({ synced: false, lines: [{ value: 'Hello' }] }, 5), null);
    assert.equal(findActiveSyncedLyricLine({ synced: true, lines: [] }, 5), null);
  });

  it('strips v1:/v2:/[bg:...] voice prefixes and matches active timestamp', () => {
    assert.equal(findActiveSyncedLyricLine(SAMPLE_LYRICS, 0.5), null);
    assert.equal(findActiveSyncedLyricLine(SAMPLE_LYRICS, 1.0), 'First line');
    assert.equal(findActiveSyncedLyricLine(SAMPLE_LYRICS, 4.9), 'First line');
    assert.equal(findActiveSyncedLyricLine(SAMPLE_LYRICS, 5.2), 'Second line');
    assert.equal(findActiveSyncedLyricLine(SAMPLE_LYRICS, 9.5), 'Backing echo');
    assert.equal(findActiveSyncedLyricLine(SAMPLE_LYRICS, 12.5), null);
    assert.equal(findActiveSyncedLyricLine(SAMPLE_LYRICS, 16.0), 'Final line');
  });
});

describe('formatCarBluetoothMetadata', () => {
  it('formats title as lyric line and artist as Song — Artist', () => {
    assert.deepEqual(formatCarBluetoothMetadata(SONG, 'First line'), {
      title: 'First line',
      artist: 'Midnight Drive — The Echoes',
    });
    assert.deepEqual(formatCarBluetoothMetadata({ title: 'Instrumental' }, 'Ooh'), {
      title: 'Ooh',
      artist: 'Instrumental',
    });
  });
});

describe('createCarLyricsTracker', () => {
  it('deduplicates repeated updates and restores on pause, gap, or toggle off', () => {
    const tracker = createCarLyricsTracker();

    // First active lyric line triggers update
    const r1 = tracker.resolve({
      enabled: true,
      isPlaying: true,
      song: SONG,
      lyrics: SAMPLE_LYRICS,
      positionSec: 1.5,
    });
    assert.equal(r1.changed, true);
    assert.equal(r1.restored, false);
    assert.deepEqual(r1.override, {
      title: 'First line',
      artist: 'Midnight Drive — The Echoes',
    });

    // Same line is deduplicated
    const r2 = tracker.resolve({
      enabled: true,
      isPlaying: true,
      song: SONG,
      lyrics: SAMPLE_LYRICS,
      positionSec: 2.5,
    });
    assert.equal(r2.changed, false);

    // Instrumental blank gap restores original metadata
    const rGap = tracker.resolve({
      enabled: true,
      isPlaying: true,
      song: SONG,
      lyrics: SAMPLE_LYRICS,
      positionSec: 12.5,
    });
    assert.equal(rGap.changed, true);
    assert.equal(rGap.restored, true);
    assert.equal(rGap.override, null);

    // Next line pushes again
    const r3 = tracker.resolve({
      enabled: true,
      isPlaying: true,
      song: SONG,
      lyrics: SAMPLE_LYRICS,
      positionSec: 15.2,
    });
    assert.equal(r3.changed, true);
    assert.equal(r3.override?.title, 'Final line');

    // Pause restores immediately
    const rPause = tracker.resolve({
      enabled: true,
      isPlaying: false,
      song: SONG,
      lyrics: SAMPLE_LYRICS,
      positionSec: 15.2,
    });
    assert.equal(rPause.changed, true);
    assert.equal(rPause.restored, true);
    assert.equal(rPause.override, null);

    // Re-enter playing then toggle setting off restores immediately
    tracker.resolve({
      enabled: true,
      isPlaying: true,
      song: SONG,
      lyrics: SAMPLE_LYRICS,
      positionSec: 15.2,
    });
    const rOff = tracker.resolve({
      enabled: false,
      isPlaying: true,
      song: SONG,
      lyrics: SAMPLE_LYRICS,
      positionSec: 15.2,
    });
    assert.equal(rOff.changed, true);
    assert.equal(rOff.restored, true);
    assert.equal(rOff.override, null);
  });
});
