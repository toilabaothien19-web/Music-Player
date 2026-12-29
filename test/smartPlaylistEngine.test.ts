import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Song } from '@/api/subsonic';
import {
  defaultSmartPlaylists,
  evaluateSmartPlaylist,
  type SmartPlaylist,
} from '@/lib/smartPlaylistEngine';

const NOW = Date.parse('2026-12-28T12:00:00Z');
const DAY = 86_400_000;

const SONGS: (Song & { created?: string })[] = [
  {
    id: 's1',
    title: 'Kind of Blue',
    artist: 'Miles Davis',
    album: 'Kind of Blue',
    genre: 'Jazz',
    suffix: 'flac',
    bitDepth: 24,
    samplingRate: 96000,
    userRating: 5,
    starred: '2026-01-01T00:00:00Z',
    year: 1959,
    playCount: 12,
    played: new Date(NOW - 45 * DAY).toISOString(),
    created: new Date(NOW - 10 * DAY).toISOString(),
    _serverKey: 'https://nav.example|alice',
  },
  {
    id: 's2',
    title: 'DSD Master',
    artist: 'Bill Evans',
    album: 'Waltz for Debby',
    genre: 'Jazz',
    suffix: 'dsf',
    bitDepth: 1,
    samplingRate: 2822400,
    userRating: 4,
    year: 1961,
    playCount: 3,
    played: new Date(NOW - 2 * DAY).toISOString(),
    created: new Date(NOW - 60 * DAY).toISOString(),
    _serverKey: 'https://jf.example|bob',
  },
  {
    id: 's3',
    title: 'Pop Hit',
    artist: 'Someone',
    album: 'Hits',
    genre: 'Pop',
    suffix: 'mp3',
    bitDepth: 16,
    samplingRate: 44100,
    userRating: 2,
    year: 2024,
    playCount: 50,
    played: new Date(NOW - 1 * DAY).toISOString(),
    created: new Date(NOW - 5 * DAY).toISOString(),
    _serverKey: 'https://nav.example|alice',
  },
];

function makePlaylist(patch: Partial<SmartPlaylist>): SmartPlaylist {
  return {
    id: 'test-pl',
    name: 'Test',
    matchMode: 'all',
    rules: [],
    sortBy: 'title',
    sortDir: 'asc',
    createdAt: NOW,
    updatedAt: NOW,
    ...patch,
  };
}

test('defaultSmartPlaylists returns 4 editable presets', () => {
  const presets = defaultSmartPlaylists();
  assert.equal(presets.length, 4);
  const hires = presets.find((p) => p.id === 'smart-hires-24bit')!;
  const matched = evaluateSmartPlaylist(hires, SONGS, { nowMs: NOW });
  assert.deepEqual(
    matched.map((s) => s.id),
    ['s2', 's1'],
  );
});

test('forgotten favorites matches starred songs not played for >= 30 days', () => {
  const preset = defaultSmartPlaylists().find((p) => p.id === 'smart-forgotten-favorites')!;
  const matched = evaluateSmartPlaylist(preset, SONGS, { nowMs: NOW });
  assert.deepEqual(
    matched.map((s) => s.id),
    ['s1'],
  );
});

test('supports genre, artist, album, codec (DSD->dsf), year range, rating, serverKey', () => {
  const dsd = evaluateSmartPlaylist(
    makePlaylist({ rules: [{ id: '1', field: 'codec', op: 'equals', value: 'DSD' }] }),
    SONGS,
    { nowMs: NOW },
  );
  assert.deepEqual(dsd.map((s) => s.id), ['s2']);

  const range = evaluateSmartPlaylist(
    makePlaylist({ rules: [{ id: '1', field: 'year', op: 'between', value: 1958, valueTo: 1962 }] }),
    SONGS,
    { nowMs: NOW },
  );
  assert.deepEqual(range.map((s) => s.id), ['s2', 's1']);

  const byServer = evaluateSmartPlaylist(
    makePlaylist({
      rules: [
        { id: '1', field: 'serverKey', op: 'equals', value: 'https://nav.example|alice' },
        { id: '2', field: 'genre', op: 'equals', value: 'Jazz' },
      ],
    }),
    SONGS,
    { nowMs: NOW },
  );
  assert.deepEqual(byServer.map((s) => s.id), ['s1']);
});

test('respects matchMode any, sorting, and limit', () => {
  const anyPl = makePlaylist({
    matchMode: 'any',
    rules: [
      { id: '1', field: 'rating', op: 'gte', value: 5 },
      { id: '2', field: 'playCount', op: 'gte', value: 40 },
    ],
    sortBy: 'playCount',
    sortDir: 'desc',
    limit: 1,
  });
  const res = evaluateSmartPlaylist(anyPl, SONGS, { nowMs: NOW });
  assert.deepEqual(res.map((s) => s.id), ['s3']);
});
