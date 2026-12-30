import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  findFailoverMatch,
  isServerMarkedOffline,
  isServerSyncedOnline,
  normalizeTrackField,
  type FailoverCandidateSong,
  type FailoverServerStatus,
} from '@/lib/playbackFailover';

const canon = (k: string) => k.trim().toLowerCase();

describe('normalizeTrackField', () => {
  it('lowercases, applies NFKC, trims, and collapses whitespace', () => {
    assert.equal(normalizeTrackField('  Blinding   Lights  '), 'blinding lights');
    assert.equal(normalizeTrackField('Ｆｕｌｌwidth   Ｔｉｔｌｅ'), 'fullwidth title');
    assert.equal(normalizeTrackField(null), '');
    assert.equal(normalizeTrackField(undefined), '');
  });
});

describe('server status helpers', () => {
  const statuses: Record<string, FailoverServerStatus> = {
    'https://lan.example|admin': {
      serverKey: 'https://lan.example|admin',
      state: 'offline',
      name: 'Jellyfin · admin',
    },
    'https://pub.example|guest': {
      serverKey: 'https://pub.example|guest',
      state: 'ok',
      name: 'Jellyfin · guest',
    },
    'https://navi.example|u': {
      serverKey: 'https://navi.example|u',
      state: 'error',
      name: 'Navidrome · u',
    },
  };

  it('detects offline and error states using canonical key comparison', () => {
    assert.equal(isServerMarkedOffline(statuses, 'HTTPS://LAN.EXAMPLE|ADMIN', canon), true);
    assert.equal(isServerMarkedOffline(statuses, 'https://navi.example|u', canon), true);
    assert.equal(isServerMarkedOffline(statuses, 'https://pub.example|guest', canon), false);
    assert.equal(isServerMarkedOffline(statuses, 'https://unknown.example|x', canon), false);
  });

  it('identifies eligible synced online servers excluding already-tried keys', () => {
    const excluded = new Set([canon('https://lan.example|admin')]);
    assert.equal(isServerSyncedOnline(statuses, 'https://pub.example|guest', canon, excluded), true);
    assert.equal(isServerSyncedOnline(statuses, 'https://lan.example|admin', canon, excluded), false);
    assert.equal(isServerSyncedOnline(statuses, 'https://navi.example|u', canon, excluded), false);
    excluded.add(canon('https://pub.example|guest'));
    assert.equal(isServerSyncedOnline(statuses, 'https://pub.example|guest', canon, excluded), false);
  });
});

describe('findFailoverMatch', () => {
  const target: FailoverCandidateSong = {
    id: 'jf-track-42',
    title: 'Midnight City',
    artist: 'M83',
    duration: 243,
  };

  it('prefers exact id match over metadata match across profiles', () => {
    const res = findFailoverMatch(
      target,
      [
        {
          serverKey: 'navi-online',
          songs: [{ id: 'nv-999', title: 'Midnight City', artist: 'M83', duration: 243 }],
        },
        {
          serverKey: 'jf-guest-online',
          songs: [{ id: 'jf-track-42', title: 'Midnight City', artist: 'M83', duration: 243 }],
        },
      ],
      new Set(['jf-admin-offline']),
      canon,
    );
    assert.ok(res);
    assert.equal(res.matchedBy, 'id');
    assert.equal(res.serverKey, 'jf-guest-online');
    assert.equal(res.song.id, 'jf-track-42');
  });

  it('falls back to normalized title + artist + duration (±2s) across servers', () => {
    const res = findFailoverMatch(
      target,
      [
        {
          serverKey: 'navi-online',
          songs: [
            { id: 'nv-100', title: '  midnight   city ', artist: 'm83', duration: 245 },
          ],
        },
      ],
      new Set(['jf-admin-offline']),
      canon,
    );
    assert.ok(res);
    assert.equal(res.matchedBy, 'metadata');
    assert.equal(res.serverKey, 'navi-online');
    assert.equal(res.song.id, 'nv-100');
  });

  it('rejects candidates whose duration differs by more than 2 seconds or artist differs', () => {
    const tooLong = findFailoverMatch(
      target,
      [
        {
          serverKey: 'navi-online',
          songs: [
            { id: 'nv-200', title: 'Midnight City', artist: 'M83', duration: 246 },
            { id: 'nv-201', title: 'Midnight City', artist: 'Other Artist', duration: 243 },
          ],
        },
      ],
      new Set(['jf-admin-offline']),
      canon,
    );
    assert.equal(tooLong, null);
  });

  it('never returns songs from excluded servers', () => {
    const res = findFailoverMatch(
      target,
      [
        {
          serverKey: 'jf-admin-offline',
          songs: [{ id: 'jf-track-42', title: 'Midnight City', artist: 'M83', duration: 243 }],
        },
      ],
      new Set(['jf-admin-offline']),
      canon,
    );
    assert.equal(res, null);
  });
});
