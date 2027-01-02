import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  albumArtMatches,
  artSearchAttempts,
  containsJapaneseScript,
  isPrivateArtUrl,
  itunesSearchUrl,
  planCoverLookup,
  planDiscordTimestamps,
  positionAfterCoverLookup,
  trackImageId,
  type DiscordClockState,
} from '@/lib/discordRpc';

const NOW = 1_700_000_000_000;
const TRACK_MS = 180_000;

function playing(trackId: string, startMs: number, sentAtMs: number): DiscordClockState {
  return { trackId, startMs, paused: false, timed: true, sentAtMs, heldPosMs: null };
}

test('a new track ignores the previous song position still sitting in the store', () => {
  const plan = planDiscordTimestamps({
    nowMs: NOW,
    trackId: 'new',
    positionMs: 95_000,
    durationMs: TRACK_MS,
    paused: false,
    prev: playing('old', NOW - 95_000, NOW - 10_000),
  });
  assert.equal(plan.send, true);
  assert.equal(plan.effectivePosMs, 0);
  assert.equal(plan.start, NOW);
  assert.equal(plan.end, NOW + TRACK_MS);
  assert.equal(plan.next.heldPosMs, 95_000);
  // 95s into a 180s song would have started 95s ago. It must not.
  assert.ok(Math.abs((plan.start ?? 0) - (NOW - 95_000)) > 90_000);

  // The store has not published a position for the new track yet.
  const stillStale = planDiscordTimestamps({
    nowMs: NOW + 3_000,
    trackId: 'new',
    positionMs: 95_000,
    durationMs: TRACK_MS,
    paused: false,
    prev: plan.next,
  });
  assert.equal(stillStale.send, false);
  assert.equal(stillStale.effectivePosMs, 0);
});

test('a position past the new duration does not put the end timestamp in the past', () => {
  const plan = planDiscordTimestamps({
    nowMs: NOW,
    trackId: 'short',
    positionMs: 95_000,
    durationMs: 60_000,
    paused: false,
    prev: playing('old', NOW - 95_000, NOW - 10_000),
  });
  assert.equal(plan.effectivePosMs, 0);
  assert.equal(plan.start, NOW);
  assert.equal(plan.end, NOW + 60_000);
  assert.ok((plan.end ?? 0) > NOW);
});

test('seek, pause and resume rebuild the clock from the real position', () => {
  const prev = playing('song', NOW - 10_000, NOW - 10_000);
  const steady = planDiscordTimestamps({
    nowMs: NOW,
    trackId: 'song',
    positionMs: 10_000,
    durationMs: TRACK_MS,
    paused: false,
    prev,
  });
  assert.equal(steady.send, false);

  const seekAt = NOW + 5_000;
  const sought = planDiscordTimestamps({
    nowMs: seekAt,
    trackId: 'song',
    positionMs: 60_000,
    durationMs: TRACK_MS,
    paused: false,
    prev,
  });
  assert.equal(sought.send, true);
  assert.equal(sought.effectivePosMs, 60_000);
  assert.equal(sought.start, seekAt - 60_000);
  assert.equal(sought.end, sought.start! + TRACK_MS);

  const paused = planDiscordTimestamps({
    nowMs: seekAt + 1000,
    trackId: 'song',
    positionMs: 60_000,
    durationMs: TRACK_MS,
    paused: true,
    prev: sought.next,
  });
  assert.equal(paused.send, true);
  assert.equal(paused.start, undefined);
  assert.equal(paused.end, undefined);
  assert.equal(paused.next.paused, true);
  assert.equal(paused.next.timed, false);

  const resumeAt = seekAt + 8_000;
  const resumed = planDiscordTimestamps({
    nowMs: resumeAt,
    trackId: 'song',
    positionMs: 60_000,
    durationMs: TRACK_MS,
    paused: false,
    prev: paused.next,
  });
  assert.equal(resumed.send, true);
  assert.equal(resumed.start, resumeAt - 60_000);
  assert.equal(resumed.end, resumed.start! + TRACK_MS);

  // In step with the clock just sent: not another update.
  const tracking = planDiscordTimestamps({
    nowMs: resumeAt + 2_000,
    trackId: 'song',
    positionMs: 62_000,
    durationMs: TRACK_MS,
    paused: false,
    prev: resumed.next,
  });
  assert.equal(tracking.send, false);
});

test('drift over 2.5s resyncs, and a second correction inside the rate-limit gap is only scheduled', () => {
  const prev = playing('song', NOW - 5_000, NOW - 200);
  const drifted = planDiscordTimestamps({
    nowMs: NOW,
    trackId: 'song',
    positionMs: 5_000 + 3_000,
    durationMs: TRACK_MS,
    paused: false,
    prev,
  });
  assert.equal(drifted.send, false);
  assert.equal(drifted.flushAtMs, prev.sentAtMs + 1600);
  assert.equal(drifted.start, NOW - 8_000);
  assert.equal(drifted.end, drifted.start! + TRACK_MS);
  // The scheduled flush still sees the old clock, so the latest position is used then.
  assert.equal(drifted.next, prev);

  const later = planDiscordTimestamps({
    nowMs: NOW + 2_000,
    trackId: 'song',
    positionMs: 40_000,
    durationMs: TRACK_MS,
    paused: false,
    prev,
  });
  assert.equal(later.send, true);
  assert.equal(later.start, NOW + 2_000 - 40_000);
  assert.equal(later.end, later.start! + TRACK_MS);
});

test('a zero duration does not invent a finished song', () => {
  const plan = planDiscordTimestamps({
    nowMs: NOW,
    trackId: 'live',
    positionMs: 0,
    durationMs: 0,
    paused: false,
    prev: null,
  });
  assert.equal(plan.send, true);
  assert.equal(plan.start, undefined);
  assert.equal(plan.end, undefined);
});

test('a Jellyfin LAN cover is private and the soundtrack title is searched, then simplified', () => {
  const lan = 'http://192.168.1.106:8096/Items/abc/Images/Primary?maxHeight=300';
  assert.equal(isPrivateArtUrl(lan), true);
  assert.equal(isPrivateArtUrl('https://10.1.2.3/Items/abc/Images/Primary'), true);
  assert.equal(isPrivateArtUrl('http://music.example.com/cover.jpg'), true);
  assert.equal(isPrivateArtUrl('file:///storage/emulated/0/cover.jpg'), true);
  assert.equal(isPrivateArtUrl('https://cdn.example.com/cover.jpg'), false);

  const plan = planCoverLookup({
    coverUrl: lan,
    artist: 'Hans Zimmer',
    album: 'Interstellar (Original Motion Picture Soundtrack)',
  });
  assert.equal(plan.needsPublicSearch, true);
  assert.equal(plan.directUrl, undefined);
  assert.equal(plan.attempts[0]?.term, 'Hans Zimmer Interstellar (Original Motion Picture Soundtrack)');
  assert.equal(plan.attempts[1]?.album, 'Interstellar');
  assert.equal(plan.attempts[1]?.artist, 'Hans Zimmer');

  assert.equal(
    albumArtMatches(plan.attempts[1]!, { artist: 'Hans Zimmer', album: 'Interstellar' }),
    true,
  );
  // The raw query still matches the short catalogue title, so a hit on the
  // first page is kept; the stripped term is only asked when that misses.
  assert.equal(
    albumArtMatches(plan.attempts[0]!, {
      artist: 'Hans Zimmer',
      album: 'Interstellar (Original Motion Picture Soundtrack)',
    }),
    true,
  );

  const direct = planCoverLookup({
    coverUrl: 'https://cdn.example.com/interstellar.jpg',
    artist: 'Hans Zimmer',
    album: 'Interstellar',
  });
  assert.equal(direct.needsPublicSearch, false);
  assert.equal(direct.directUrl, 'https://cdn.example.com/interstellar.jpg');
  assert.equal(direct.attempts.length, 0);
});

test('edition and feat. suffixes are removed once, not stacked into duplicate queries', () => {
  const attempts = artSearchAttempts('Radiohead', 'Kid A (Deluxe Edition) [Instrumental]');
  assert.equal(attempts.length, 2);
  assert.match(attempts[0]!.term, /Deluxe Edition/);
  assert.equal(attempts[1]!.album, 'Kid A');
  const feat = artSearchAttempts('Adele (feat. Someone)', '21');
  assert.equal(feat.some((q) => q.artist === 'Adele'), true);
});

test('cover lookup uses a fresher position but not a held leftover or a new track at zero', () => {
  assert.equal(
    positionAfterCoverLookup({
      songId: 'song',
      decidedPosMs: 0,
      liveSongId: 'song',
      livePosSec: 2.4,
      heldPosMs: null,
    }),
    2400,
  );
  assert.equal(
    positionAfterCoverLookup({
      songId: 'song',
      decidedPosMs: 0,
      liveSongId: 'song',
      livePosSec: 0,
      heldPosMs: 95_000,
    }),
    0,
  );
  assert.equal(
    positionAfterCoverLookup({
      songId: 'song',
      decidedPosMs: 0,
      liveSongId: 'song',
      livePosSec: 95,
      heldPosMs: 95_000,
    }),
    0,
  );
  assert.equal(
    positionAfterCoverLookup({
      songId: 'song',
      decidedPosMs: 1_000,
      liveSongId: 'other',
      livePosSec: 40,
    }),
    1_000,
  );
});

test('Japanese names search the JP iTunes store and a missing album image falls back to the track id', () => {
  assert.equal(containsJapaneseScript('宇多田ヒカル'), true);
  assert.equal(containsJapaneseScript('Hikaru Utada'), false);
  const jp = itunesSearchUrl('宇多田ヒカル First Love', 'JP');
  assert.match(jp, /country=JP/);
  assert.match(jp, /term=/);
  const plain = itunesSearchUrl('Radiohead Kid A');
  assert.equal(plain.includes('country='), false);

  assert.equal(trackImageId({ id: 'track', albumId: 'album', coverArt: 'cover-item' }), 'cover-item');
  assert.equal(
    trackImageId({ id: 'track', albumId: 'album', coverArt: 'https://cdn.example.com/a.jpg' }),
    'track',
  );
  assert.equal(trackImageId({ id: 'album', albumId: 'album', coverArt: 'album' }), undefined);
});

test('brief forward stale Rust ticks right after a track change stay held at 0', () => {
  const first = planDiscordTimestamps({
    nowMs: 10_000,
    trackId: 'track-b',
    positionMs: 95_000,
    durationMs: 200_000,
    paused: false,
    prev: {
      trackId: 'track-a',
      startMs: -85_000,
      paused: false,
      timed: true,
      sentAtMs: 9_500,
      heldPosMs: null,
    },
  });
  assert.equal(first.send, true);
  assert.equal(first.effectivePosMs, 0);
  assert.equal(first.next.heldPosMs, 95_000);

  // Rust emits +250ms and +500ms stale ticks from track-a right after transition.
  const tick1 = planDiscordTimestamps({
    nowMs: 10_250,
    trackId: 'track-b',
    positionMs: 95_250,
    durationMs: 200_000,
    paused: false,
    prev: first.next,
  });
  assert.equal(tick1.send, false);
  assert.equal(tick1.effectivePosMs, 0);

  const tick2 = planDiscordTimestamps({
    nowMs: 10_500,
    trackId: 'track-b',
    positionMs: 95_500,
    durationMs: 200_000,
    paused: false,
    prev: first.next,
  });
  assert.equal(tick2.send, false);
  assert.equal(tick2.effectivePosMs, 0);

  assert.equal(
    positionAfterCoverLookup({
      songId: 'track-b',
      decidedPosMs: 0,
      liveSongId: 'track-b',
      livePosSec: 95.5,
      heldPosMs: 95_000,
    }),
    0,
  );

  // Genuine reset to 0 releases the hold.
  const reset = planDiscordTimestamps({
    nowMs: 10_800,
    trackId: 'track-b',
    positionMs: 0,
    durationMs: 200_000,
    paused: false,
    prev: first.next,
  });
  assert.equal(reset.next.heldPosMs, null);
});
