import assert from 'node:assert/strict';
import { test } from 'node:test';

import { isTvSizeCandidate, pickLyrics } from '@/lib/lrclibPick';

const live = { duration: 300, syncedLyrics: '[00:20.00] Hello\n[00:25.00] there', plainLyrics: '' };
const studio = { duration: 201, syncedLyrics: '[00:10.00] Hello', plainLyrics: 'Hello' };

test('timed lyrics come from the recording of the same length', () => {
  assert.equal(pickLyrics([live, studio], 200), studio.syncedLyrics);
});

test('from another version, only the words', () => {
  assert.equal(pickLyrics([live], 200), 'Hello\nthere');
  assert.equal(pickLyrics([{ ...live, instrumental: true }], 200), null);
  assert.equal(pickLyrics([], 200), null);
});

test('without a length, the first with lyrics', () => {
  assert.equal(pickLyrics([{}, live, studio]), live.syncedLyrics);
});

test('a TV-size opening is not accepted for the full song', () => {
  const full = {
    duration: 240,
    syncedLyrics: '[00:12.00] Full\n[03:50.00] end',
    plainLyrics: 'Full',
  };
  const tv = {
    duration: 89,
    syncedLyrics: '[00:05.00] TV\n[01:25.00] cut',
    plainLyrics: 'TV cut',
  };
  assert.equal(isTvSizeCandidate(tv, 240), true);
  assert.equal(isTvSizeCandidate(full, 240), false);
  assert.equal(isTvSizeCandidate(live, 200), false);
  assert.equal(isTvSizeCandidate(studio, 200), false);
  assert.equal(pickLyrics([tv, full], 240), full.syncedLyrics);
  assert.equal(pickLyrics([tv], 240), null);
  // No duration on the file, but the last stamp dies in the first third.
  const truncated = { syncedLyrics: '[00:10.00] only\n[01:05.00] this', plainLyrics: 'only this' };
  assert.equal(isTvSizeCandidate(truncated, 240), true);
  assert.equal(pickLyrics([truncated, full], 240), full.syncedLyrics);
  // duration: 0 is missing metadata, not a 0-second TV cut.
  const zeroDurFull = {
    duration: 0,
    syncedLyrics: '[00:12.00] Full\n[03:50.00] end',
    plainLyrics: 'Full',
  };
  assert.equal(isTvSizeCandidate(zeroDurFull, 240), false);
  const zeroDurCut = {
    duration: 0,
    syncedLyrics: '[00:05.00] TV\n[01:10.00] cut',
    plainLyrics: 'TV cut',
  };
  assert.equal(isTvSizeCandidate(zeroDurCut, 240), true);
});
