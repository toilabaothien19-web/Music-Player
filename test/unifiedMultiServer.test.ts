import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Artist } from '@/api/subsonic';
import { lookupBySong, storageSongKey } from '@/lib/mediaKey';
import {
  clearMergedArtistSources,
  getMergedArtistSources,
  mergeArtistsAcrossServers,
  normalizeArtistName,
} from '@/lib/unifiedArtists';

test('storageSongKey keeps primary/untagged songs backwards compatible', () => {
  assert.equal(storageSongKey('42'), '42');
  assert.equal(storageSongKey('42', 'https://a|u', 'https://a|u'), '42');
  const sec = storageSongKey('42', 'https://b|u', 'https://a|u');
  assert.notEqual(sec, '42');
  assert.ok(sec.endsWith(':42'));
});

test('lookupBySong prevents ID collisions between primary and secondary servers', () => {
  const primary = 'https://a|u';
  const secondary = 'https://b|u';
  const secKey = storageSongKey('100', secondary, primary);
  const map: Record<string, string> = {
    '100': 'file:///primary/100.flac',
    [secKey]: 'file:///secondary/100.flac',
  };

  assert.equal(lookupBySong(map, { id: '100' }, primary), 'file:///primary/100.flac');
  assert.equal(lookupBySong(map, { id: '100', _serverKey: primary }, primary), 'file:///primary/100.flac');
  assert.equal(lookupBySong(map, { id: '100', _serverKey: secondary }, primary), 'file:///secondary/100.flac');
  // Uncached secondary song must NOT accidentally fall back to primary song with same id.
  assert.equal(lookupBySong({ '100': 'file:///primary/100.flac' }, { id: '100', _serverKey: secondary }, primary), undefined);
});

test('mergeArtistsAcrossServers groups duplicate normalized names and preserves sources', () => {
  clearMergedArtistSources();
  const artists: Artist[] = [
    { id: 'a1', name: 'Miles Davis', albumCount: 3, _serverKey: 'https://s1|alice' },
    { id: 'a2', name: '  miles   davis ', albumCount: 2, coverArt: 'art-2', _serverKey: 'https://s2|bob' },
    { id: 'b1', name: 'Radiohead', albumCount: 5, _serverKey: 'https://s1|alice' },
  ];

  const merged = mergeArtistsAcrossServers(artists);
  assert.equal(merged.length, 2);

  const miles = merged.find((a) => normalizeArtistName(a.name) === 'miles davis')!;
  assert.equal(miles.id, 'a2'); // prefers entry with coverArt
  assert.equal(miles.albumCount, 5);
  assert.equal(miles._mergedSources?.length, 2);
  assert.deepEqual(getMergedArtistSources('a2'), [
    { id: 'a1', serverKey: 'https://s1|alice' },
    { id: 'a2', serverKey: 'https://s2|bob' },
  ]);
});

test('mergeArtistsAcrossServers leaves single-server lists untouched', () => {
  clearMergedArtistSources();
  const single: Artist[] = [
    { id: '1', name: 'Artist One', _serverKey: 'https://s1|alice' },
    { id: '2', name: 'Artist One', _serverKey: 'https://s1|alice' },
  ];
  assert.equal(mergeArtistsAcrossServers(single).length, 2);
});
