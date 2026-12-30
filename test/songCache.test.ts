/** Unit tests for rolling song cache policy, cellular Opus default, and shared ReplayGain math. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { resolveTranscodeFormat } from '@/lib/audioQuality';
import { computeReplayGain, RG_MAX_DB, RG_MIN_DB } from '@/lib/replayGain';
import {
  atomicDownloadToCache,
  canServeCachedEntry,
  classifyCacheQuality,
  createSerialQueue,
  planCacheEviction,
  shouldAcceptIncomingCache,
  type CachePolicyEntry,
} from '@/lib/songCachePolicy';

describe('atomicDownloadToCache', () => {
  it('deletes .part and does not commit on HTTP error, error body, short file, or exception', async () => {
    const cases: {
      name: string;
      download: () => Promise<{ status: number; expectedBytes: number; isErrorBody: boolean }>;
      statSize: () => Promise<number>;
    }[] = [
      {
        name: 'HTTP 500',
        download: async () => ({ status: 500, expectedBytes: 100, isErrorBody: false }),
        statSize: async () => 100,
      },
      {
        name: 'error body header',
        download: async () => ({ status: 200, expectedBytes: 100, isErrorBody: true }),
        statSize: async () => 100,
      },
      {
        name: 'short write',
        download: async () => ({ status: 200, expectedBytes: 100, isErrorBody: false }),
        statSize: async () => 40,
      },
      {
        name: 'thrown network error',
        download: async () => {
          throw new Error('timeout');
        },
        statSize: async () => 0,
      },
    ];

    for (const c of cases) {
      const removed: string[] = [];
      let moved = false;
      let committed = false;
      const ok = await atomicDownloadToCache({
        tempUri: 'file:///cache/a.flac.part',
        destUri: 'file:///cache/a.flac',
        download: c.download,
        statSize: c.statSize,
        move: async () => {
          moved = true;
        },
        remove: async (u) => {
          removed.push(u);
        },
        onCommit: async () => {
          committed = true;
        },
      });
      assert.equal(ok, false, c.name);
      assert.equal(moved, false, c.name);
      assert.equal(committed, false, c.name);
      assert.deepEqual(removed, ['file:///cache/a.flac.part'], c.name);
    }
  });

  it('moves .part to dest and commits only after passing checks', async () => {
    const events: string[] = [];
    const ok = await atomicDownloadToCache({
      tempUri: 'file:///cache/a.flac.part',
      destUri: 'file:///cache/a.flac',
      download: async (to) => {
        events.push(`dl:${to}`);
        return { status: 200, expectedBytes: 1024, isErrorBody: false };
      },
      statSize: async (uri) => {
        events.push(`stat:${uri}`);
        return 1024;
      },
      move: async (from, to) => {
        events.push(`mv:${from}->${to}`);
      },
      remove: async (uri) => {
        events.push(`rm:${uri}`);
      },
      onCommit: async (bytes) => {
        events.push(`commit:${bytes}`);
      },
    });
    assert.equal(ok, true);
    assert.deepEqual(events, [
      'dl:file:///cache/a.flac.part',
      'stat:file:///cache/a.flac.part',
      'rm:file:///cache/a.flac',
      'mv:file:///cache/a.flac.part->file:///cache/a.flac',
      'commit:1024',
    ]);
  });
});

describe('planCacheEviction', () => {
  it('never evicts pinned or protected entries even when oldest and over limit', () => {
    const entries: Record<string, CachePolicyEntry> = {
      pinnedOld: { uri: 'p', bytes: 500, playedAt: 1, pinned: true, quality: 'lossless' },
      keepOld: { uri: 'k', bytes: 400, playedAt: 2, pinned: false, quality: 'lossless' },
      drop1: { uri: 'd1', bytes: 300, playedAt: 3, pinned: false, quality: 'transcoded', bitRate: 192 },
      drop2: { uri: 'd2', bytes: 300, playedAt: 4, pinned: false, quality: 'lossless' },
      newest: { uri: 'n', bytes: 300, playedAt: 5, pinned: false, quality: 'lossless' },
    };
    const drop = planCacheEviction(entries, 1200, new Set(['keepOld']));
    assert.deepEqual(drop, ['drop1', 'drop2']);
  });

  it('returns empty array when within limit', () => {
    const entries: Record<string, CachePolicyEntry> = {
      a: { uri: 'a', bytes: 200, playedAt: 1 },
    };
    assert.deepEqual(planCacheEviction(entries, 500, new Set()), []);
  });
});

describe('lossless vs transcoded cache quality', () => {
  const lossless: CachePolicyEntry = { uri: 'a.flac', bytes: 1000, playedAt: 1, quality: 'lossless' };
  const transcoded: CachePolicyEntry = {
    uri: 'a.opus',
    bytes: 200,
    bitRate: 192,
    playedAt: 1,
    quality: 'transcoded',
    codec: 'opus',
  };

  it('classifies quality tier from bitrate', () => {
    assert.equal(classifyCacheQuality(undefined), 'lossless');
    assert.equal(classifyCacheQuality(0), 'lossless');
    assert.equal(classifyCacheQuality(192), 'transcoded');
  });

  it('prevents transcoded from overwriting lossless while allowing lossless upgrades', () => {
    assert.equal(shouldAcceptIncomingCache(undefined, 'transcoded'), true);
    assert.equal(shouldAcceptIncomingCache(lossless, 'transcoded'), false);
    assert.equal(shouldAcceptIncomingCache(transcoded, 'lossless'), true);
    assert.equal(shouldAcceptIncomingCache(lossless, 'lossless'), false);
    assert.equal(shouldAcceptIncomingCache(transcoded, 'transcoded'), false);
  });

  it('skips cached transcoded copies when requesting Original (Wi-Fi) or using audiophile engine', () => {
    assert.equal(canServeCachedEntry(lossless, 0, false, true), true);
    assert.equal(canServeCachedEntry(transcoded, 0, false, false), false);
    assert.equal(canServeCachedEntry(transcoded, 192, false, true), false);
    assert.equal(canServeCachedEntry(transcoded, 192, false, false), true);
    assert.equal(canServeCachedEntry(transcoded, 320, false, false), false);
    assert.equal(canServeCachedEntry(transcoded, 0, true, false), true);
  });
});

describe('createSerialQueue', () => {
  it('serializes async operations strictly in FIFO order even after rejection', async () => {
    const q = createSerialQueue();
    const order: string[] = [];
    const p1 = q.enqueue(async () => {
      order.push('1-start');
      await new Promise((r) => setTimeout(r, 15));
      order.push('1-end');
      throw new Error('boom');
    });
    const p2 = q.enqueue(async () => {
      order.push('2-start');
      order.push('2-end');
      return 42;
    });
    await assert.rejects(p1, /boom/);
    assert.equal(await p2, 42);
    assert.deepEqual(order, ['1-start', '1-end', '2-start', '2-end']);
  });
});

describe('resolveTranscodeFormat', () => {
  it('defaults cellular transcoding to opus while honoring explicit choices and Wi-Fi default', () => {
    assert.equal(resolveTranscodeFormat(192, '', true), 'opus');
    assert.equal(resolveTranscodeFormat(192, 'mp3', true), 'mp3');
    assert.equal(resolveTranscodeFormat(192, 'aac', true), 'aac');
    assert.equal(resolveTranscodeFormat(192, '', false), '');
    assert.equal(resolveTranscodeFormat(0, '', true), '');
  });
});

describe('computeReplayGain', () => {
  const song = {
    replayGain: { trackGain: -6, albumGain: -2, trackPeak: 0.9, albumPeak: 0.95 },
  };

  it('uses album gain on album playback without shuffle, and track gain otherwise in auto mode', () => {
    const albumRg = computeReplayGain({
      mode: 'auto',
      preampDb: 0,
      song,
      sourceHref: '/album/123',
      shuffle: false,
    });
    assert.equal(albumRg.trackDb, -2);

    const shuffledRg = computeReplayGain({
      mode: 'auto',
      preampDb: 0,
      song,
      sourceHref: '/album/123',
      shuffle: true,
    });
    assert.equal(shuffledRg.trackDb, -6);

    const playlistRg = computeReplayGain({
      mode: 'auto',
      preampDb: 0,
      song,
      sourceHref: '/playlist/1',
      shuffle: false,
    });
    assert.equal(playlistRg.trackDb, -6);
  });

  it('clamps extreme tags, ignores NaN, caps against peak, and zeroes when off', () => {
    assert.deepEqual(
      computeReplayGain({ mode: 'off', preampDb: 4, song, sourceHref: '/album/1', shuffle: false }),
      { linearFactor: 1, trackDb: 0, preampDb: 0 },
    );

    const clampedHigh = computeReplayGain({
      mode: 'track',
      preampDb: 0,
      song: { replayGain: { trackGain: 30 } },
      sourceHref: null,
      shuffle: false,
    });
    assert.equal(clampedHigh.trackDb, RG_MAX_DB);

    const clampedLow = computeReplayGain({
      mode: 'track',
      preampDb: 0,
      song: { replayGain: { trackGain: -40 } },
      sourceHref: null,
      shuffle: false,
    });
    assert.equal(clampedLow.trackDb, RG_MIN_DB);

    const nanRg = computeReplayGain({
      mode: 'track',
      preampDb: 5,
      song: { replayGain: { trackGain: Number.NaN } },
      sourceHref: null,
      shuffle: false,
    });
    assert.deepEqual(nanRg, { linearFactor: 1, trackDb: 0, preampDb: 0 });

    const capped = computeReplayGain({
      mode: 'track',
      preampDb: 6,
      song: { replayGain: { trackGain: 2, trackPeak: 1.0 } },
      sourceHref: null,
      shuffle: false,
    });
    assert.ok(capped.linearFactor <= 1.0001);
  });
});
