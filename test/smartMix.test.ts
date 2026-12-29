import assert from 'node:assert/strict';
import test from 'node:test';

import {
  artistKeyOf,
  buildCoOccurrenceMap,
  buildDiverseMix,
  genresOfSong,
  normalizeGenreToken,
  scoreCandidateAlbums,
  scoreCandidateSong,
  scoreRelatedArtists,
  splitGenres,
  type AlbumLike,
  type ArtistLike,
  type MultiSignalContext,
  type SongLike,
} from '@/lib/similarity';

function makeSong(
  id: string,
  artist: string,
  opts: Partial<SongLike> = {},
): SongLike {
  return {
    id,
    artistId: `id:${artist}`,
    artist,
    genre: opts.genre,
    genres: opts.genres,
    year: opts.year,
    starred: opts.starred,
  };
}

function makeRng(seed = 42): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

test('normalizeGenreToken and splitGenres match fuzzy genre tags', () => {
  assert.equal(normalizeGenreToken('J-Pop'), 'jpop');
  assert.equal(normalizeGenreToken(' jpop '), 'jpop');
  assert.equal(normalizeGenreToken('Post-Rock'), 'postrock');
  assert.deepEqual(splitGenres('Electronic / Synth-pop; J-Pop, Indie'), [
    'electronic',
    'synthpop',
    'jpop',
    'indie',
  ]);
  assert.deepEqual(
    genresOfSong(makeSong('1', 'Seed', { genre: 'J-Pop; Anisong' })),
    ['jpop', 'anisong'],
  );
});

test('Jellyfin similarArtists=[] still yields a 30-track diverse multi-artist mix', () => {
  const seedArtist = 'SeedArtist';
  const seedSongs: SongLike[] = Array.from({ length: 15 }, (_, i) =>
    makeSong(`seed-${i}`, seedArtist, { genre: 'J-Pop', year: 2022 }),
  );
  const otherArtists = [
    'ArtistB',
    'ArtistC',
    'ArtistD',
    'ArtistE',
    'ArtistF',
    'ArtistG',
    'ArtistH',
    'ArtistI',
    'ArtistJ',
    'ArtistK',
    'ArtistL',
  ];
  const otherSongs: SongLike[] = [];
  for (const a of otherArtists) {
    for (let i = 0; i < 4; i++) {
      otherSongs.push(
        makeSong(`${a}-${i}`, a, {
          genre: i % 2 === 0 ? 'jpop' : 'Electronic / Synth-pop',
          year: 2021 + (i % 3),
        }),
      );
    }
  }

  // Co-occurrence: ArtistB and ArtistC share a playlist with SeedArtist; ArtistD is starred alongside SeedArtist.
  const playlistLists: SongLike[][] = [
    [seedSongs[0], otherSongs.find((s) => s.artist === 'ArtistB')!, otherSongs.find((s) => s.artist === 'ArtistC')!],
  ];
  const starredSongs: SongLike[] = [
    seedSongs[1],
    otherSongs.find((s) => s.artist === 'ArtistD')!,
  ];
  const coMap = buildCoOccurrenceMap(artistKeyOf({ artist: seedArtist }), playlistLists, starredSongs);

  const ctx: MultiSignalContext = {
    seedArtistId: `id:${seedArtist}`,
    seedArtistName: seedArtist,
    seedGenres: ['jpop'],
    seedYear: 2022,
    similarArtistIds: new Set(), // Jellyfin returns empty similarArtists!
    similarArtistNames: new Set(),
    serverSimilarSongIds: new Set(),
    coOccurringArtistScores: coMap,
    recentArtistKeys: new Set(['artistd']),
  };

  const opener = seedSongs[0];
  const allCandidates = [...seedSongs.slice(1), ...otherSongs].map((song) => ({
    song,
    score: scoreCandidateSong(song, ctx),
  }));

  const mix = buildDiverseMix(allCandidates, {
    seedArtistId: `id:${seedArtist}`,
    seedArtistName: seedArtist,
    opener,
    targetCount: 30,
    maxSeedRatio: 0.25,
    maxPerOtherArtist: 3,
    rng: makeRng(7),
  });

  assert.equal(mix.length, 30, 'expected 30 tracks');
  assert.equal(mix[0].id, opener.id, 'opener should be first');

  const seedCount = mix.filter((s) => artistKeyOf(s) === artistKeyOf({ artist: seedArtist })).length;
  assert.ok(seedCount <= 6, `expected seed <= 6 (<=20% / <=30%), got ${seedCount}`);

  const distinctArtists = new Set(mix.map((s) => artistKeyOf(s)));
  assert.ok(distinctArtists.size >= 10, `expected >= 10 distinct artists, got ${distinctArtists.size}`);

  const nonSeedCount = mix.length - seedCount;
  assert.ok(nonSeedCount >= 21, `expected >= 70% non-seed tracks, got ${nonSeedCount}`);

  // No artist exceeds cap (3 for non-seed).
  const counts = new Map<string, number>();
  for (const s of mix) {
    const k = artistKeyOf(s);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  for (const [k, c] of counts) {
    if (k !== artistKeyOf({ artist: seedArtist })) {
      assert.ok(c <= 3, `non-seed artist ${k} exceeded cap 3 with ${c}`);
    }
  }

  // Strictly NO two consecutive tracks by the same artist.
  for (let i = 1; i < mix.length; i++) {
    assert.notEqual(
      artistKeyOf(mix[i]),
      artistKeyOf(mix[i - 1]),
      `consecutive duplicate artist at index ${i - 1} and ${i}: ${mix[i].artist}`,
    );
  }

  // Co-occurring / fuzzy-genre artists outrank unrelated filler.
  const unrelated = makeSong('unrelated-1', 'NoiseArtist', { genre: 'Classical', year: 1960 });
  const coSong = otherSongs.find((s) => s.artist === 'ArtistB')!;
  const fuzzySong = otherSongs.find((s) => s.artist === 'ArtistE' && s.genre === 'jpop')!;
  assert.ok(scoreCandidateSong(coSong, ctx) > scoreCandidateSong(fuzzySong, ctx));
  assert.ok(scoreCandidateSong(fuzzySong, ctx) > scoreCandidateSong(unrelated, ctx));
});

test('scoreCandidateAlbums and scoreRelatedArtists exclude seed artist and rank multi-signal matches', () => {
  const ctx: MultiSignalContext = {
    seedArtistId: 'id:Seed',
    seedArtistName: 'Seed',
    seedGenres: ['jpop'],
    seedYear: 2023,
    similarArtistIds: new Set(['id:SimA']),
    similarArtistNames: new Set(['sima']),
    coOccurringArtistScores: new Map([['cob', 2]]),
  };

  const albums: AlbumLike[] = [
    { id: 'current', artistId: 'id:Seed', artist: 'Seed', genre: 'J-Pop', year: 2023 },
    { id: 'same-artist', artistId: 'id:Seed', artist: 'Seed', genre: 'J-Pop', year: 2021 },
    { id: 'sim-alb', artistId: 'id:SimA', artist: 'SimA', genre: 'Pop', year: 2022 },
    { id: 'co-alb', artistId: 'id:CoB', artist: 'CoB', genre: 'Rock', year: 2020 },
    { id: 'genre-alb', artistId: 'id:GenC', artist: 'GenC', genre: 'jpop / Indie', year: 2024 },
    { id: 'unrelated-alb', artistId: 'id:Other', artist: 'Other', genre: 'Jazz', year: 1970 },
  ];

  const simAlbums = scoreCandidateAlbums(albums, ctx, new Set(['current']), 'seed', 10);
  assert.deepEqual(
    simAlbums.map((a) => a.id),
    ['sim-alb', 'co-alb', 'genre-alb'],
  );

  const artists: ArtistLike[] = [
    { id: 'id:Seed', name: 'Seed' },
    { id: 'id:SimA', name: 'SimA' },
    { id: 'id:CoB', name: 'CoB' },
    { id: 'id:GenC', name: 'GenC' },
    { id: 'id:Other', name: 'Other' },
  ];
  const simArtists = scoreRelatedArtists(
    artists,
    ctx,
    'seed',
    [{ artistId: 'id:GenC', artist: 'GenC', genre: 'J-Pop' }],
    10,
  );
  assert.deepEqual(
    simArtists.map((a) => a.id),
    ['id:SimA', 'id:CoB', 'id:GenC'],
  );
});
