/** Unit tests for Japanese Romaji (offline Kana + online dt=rm with ||| delimiter, binary-split fallback, v2 cache & Kanji safety) and lyrics quality scoring. */
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import {
  chunkRomajiLines,
  clearRomajiMemoryCache,
  getInitialRomajiLines,
  hasJapaneseKana,
  hasJapaneseKanji,
  kanaToRomaji,
  parseGoogleRomajiResponse,
  resolveLyricsRomaji,
  ROMAJI_CACHE_VERSION,
  romajiCacheKey,
  safeOfflineRomaji,
  type RomajiCacheStorage,
} from '@/lib/japaneseRomaji';
import { isValidLyrics, lyricsPriorityScore, pickBestLyrics } from '@/lib/lyricsQuality';

function createMemoryStorage(): RomajiCacheStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    async get(key) {
      return map.get(key) ?? null;
    },
    async set(key, value) {
      map.set(key, value);
    },
  };
}

describe('japaneseRomaji', () => {
  beforeEach(() => {
    clearRomajiMemoryCache();
  });

  it('converts pure Hiragana and Katakana accurately including digraphs, sokuon, chouonpu, and n', () => {
    assert.equal(hasJapaneseKana('こんにちは'), true);
    assert.equal(kanaToRomaji('こんにちは'), 'konnichiha');
    assert.equal(kanaToRomaji('きゃきゅきょ'), 'kyakyukyo');
    assert.equal(kanaToRomaji('がっこう'), 'gakkou');
    assert.equal(kanaToRomaji('まっちゃ'), 'matcha');
    assert.equal(kanaToRomaji('コーヒー'), 'koohii');
    assert.equal(kanaToRomaji('れんあい'), "ren'ai");
    assert.equal(kanaToRomaji('ファンタジー'), 'fantajii');
    assert.equal(kanaToRomaji('ティッシュ'), 'tisshu');
    assert.equal(kanaToRomaji('ヴァイオリン'), 'vaiorin');
    assert.equal(safeOfflineRomaji('さくら'), 'sakura');
    assert.equal(safeOfflineRomaji('コーヒー'), 'koohii');
  });

  it('detects Kanji and refuses to return mixed Kanji+Romaji strings offline', () => {
    assert.equal(hasJapaneseKanji('行く先が正しいかどうかも'), true);
    assert.equal(hasJapaneseKanji('こんにちは'), false);
    assert.equal(safeOfflineRomaji('行く先が正しいかどうかも'), undefined);
    assert.equal(safeOfflineRomaji('東京のひかり'), undefined);
    assert.equal(safeOfflineRomaji('東京'), undefined);
    assert.equal(safeOfflineRomaji('Hello World'), undefined);
    assert.equal(safeOfflineRomaji(''), undefined);
  });

  it('namespaces cache keys with v2 version prefix to bypass stale v1 entries', () => {
    const key = romajiCacheKey('track-1', ['行く先が正しいかどうかも']);
    assert.ok(key.startsWith(`${ROMAJI_CACHE_VERSION}_track-1_`));
    assert.equal(ROMAJI_CACHE_VERSION, 'v2');
  });

  it('splits accurately when Google dt=rm collapses all newlines but preserves ||| delimiter', () => {
    const collapsedNewlines = [
      [
        [
          null,
          null,
          null,
          'Iku saki ga tadashii ka dou ka mo ||| Inochi no kachi wa douka shite iku ||| 行ku先ga正shii',
        ],
      ],
    ];
    assert.deepEqual(
      parseGoogleRomajiResponse(collapsedNewlines, 3, [
        '行く先が正しいかどうかも',
        '命の価値はどうかしていく',
        '行く先が正しい',
      ]),
      [
        'Iku saki ga tadashii ka dou ka mo',
        'Inochi no kachi wa douka shite iku',
        undefined,
      ],
    );

    // Mismatched response without ||| or \n must return null (never dump into line 0)
    const strippedDelimiters = [
      [[null, null, null, 'Iku saki ga tadashii ka dou ka mo Inochi no kachi wa douka shite iku']],
    ];
    assert.equal(parseGoogleRomajiResponse(strippedDelimiters, 2), null);
  });

  it('drops abnormally long (> 8x source) Romaji outputs', () => {
    const payload = [
      [[null, null, null, 'Iku saki ga tadashii ka dou ka mo Inochi no kachi wa douka shite iku']],
    ];
    assert.deepEqual(parseGoogleRomajiResponse(payload, 1, ['光']), [undefined]);
  });

  it('chunks long lyrics accounting for ||| separator length while preserving original indices', () => {
    const items = [
      { index: 0, text: 'あ'.repeat(10) },
      { index: 2, text: 'い'.repeat(10) },
      { index: 5, text: 'う'.repeat(10) },
    ];
    // LINE_SEP is '\n ||| \n' (length 7): 10 + 7 + 10 = 27 fits in 28, third overflows
    const chunks = chunkRomajiLines(items, 28);
    assert.equal(chunks.length, 2);
    assert.deepEqual(
      chunks[0].map((c) => c.index),
      [0, 2],
    );
    assert.deepEqual(
      chunks[1].map((c) => c.index),
      [5],
    );
  });

  it('binary-splits automatically when Google strips ||| and never dumps whole song into line 0', async () => {
    const storage = createMemoryStorage();
    const lineMap: Record<string, string> = {
      '行く先が正しいかどうかも': 'Iku saki ga tadashii ka dou ka mo',
      '命の価値はどうかしていく': 'Inochi no kachi wa douka shite iku',
      '夜明け前の光': 'Yoake mae no hikari',
      '走り出す風': 'Hashiridasu kaze',
    };
    const queries: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      const q = url.searchParams.get('q') ?? '';
      queries.push(q);
      const parts = q.split(/\s*\|\|\|\s*/).map((p) => p.trim());
      if (parts.length > 1) {
        // Simulate Google stripping BOTH newlines AND ||| delimiters on multi-line batches.
        const merged = parts.map((p) => lineMap[p] ?? '').join(' ');
        return new Response(JSON.stringify([[[null, null, null, merged]]]), { status: 200 });
      }
      const rom = lineMap[parts[0]] ?? '';
      return new Response(JSON.stringify([[[null, null, null, rom]]]), { status: 200 });
    };

    const lines = [
      { value: '行く先が正しいかどうかも' },
      { value: '命の価値はどうかしていく' },
      { value: '夜明け前の光' },
      { value: '走り出す風' },
    ];

    const res = await resolveLyricsRomaji({
      songId: 'split-track',
      lines,
      storage,
      fetchImpl: mockFetch,
    });
    // Must have split from 4 -> 2+2 -> 1+1+1+1 = 7 requests total
    assert.equal(queries.length, 7);
    assert.deepEqual(res, [
      'Iku saki ga tadashii ka dou ka mo',
      'Inochi no kachi wa douka shite iku',
      'Yoake mae no hikari',
      'Hashiridasu kaze',
    ]);
  });

  it('fetches online once with ||| delimiter, persists to v2 cache, and keeps existing translations untouched', async () => {
    const storage = createMemoryStorage();
    let fetchCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      fetchCalls++;
      const url = new URL(String(input));
      assert.ok(url.toString().includes('translate.googleapis.com/translate_a/single'));
      assert.ok(url.searchParams.get('q')?.includes('|||'));
      return new Response(
        JSON.stringify([
          [
            [
              null,
              null,
              null,
              'Iku saki ga tadashii ka dou ka mo ||| Inochi no kachi wa douka shite iku',
            ],
          ],
        ]),
        { status: 200 },
      );
    };

    const lines = [
      { value: '行く先が正しいかどうかも' },
      { value: 'さくら' },
      { value: '命の価値はどうかしていく' },
      { value: '秘密の言葉', translation: 'Secret words' },
    ];

    const first = await resolveLyricsRomaji({
      songId: 'track-1',
      lines,
      storage,
      fetchImpl: mockFetch,
    });
    assert.equal(fetchCalls, 1);
    assert.deepEqual(first, [
      'Iku saki ga tadashii ka dou ka mo',
      'sakura',
      'Inochi no kachi wa douka shite iku',
      undefined,
    ]);
    assert.ok(storage.map.has(romajiCacheKey('track-1', lines.map((l) => l.value))));

    // Second call hits memory cache without invoking fetch
    const second = await resolveLyricsRomaji({
      songId: 'track-1',
      lines,
      storage,
      fetchImpl: mockFetch,
    });
    assert.equal(fetchCalls, 1);
    assert.deepEqual(second, first);

    // Clearing memory cache still hits disk cache without invoking fetch
    clearRomajiMemoryCache();
    assert.equal(getInitialRomajiLines('track-1', lines)[0], undefined);
    const third = await resolveLyricsRomaji({
      songId: 'track-1',
      lines,
      storage,
      fetchImpl: mockFetch,
    });
    assert.equal(fetchCalls, 1);
    assert.deepEqual(third, first);
  });

  it('never leaks Kanji and does not poison cache when network fails', async () => {
    const storage = createMemoryStorage();
    const failingFetch: typeof fetch = async () => {
      throw new Error('offline');
    };
    const lines = [
      { value: '行く先が正しいかどうかも' },
      { value: 'さくら' },
    ];

    const res = await resolveLyricsRomaji({
      songId: 'offline-track',
      lines,
      storage,
      fetchImpl: failingFetch,
    });
    assert.deepEqual(res, [undefined, 'sakura']);
    assert.equal(storage.map.size, 0);
  });
});

describe('lyricsQuality', () => {
  const corrupt = { synced: true, lines: [{ start: 0, value: '   ' }, { start: 1000, value: '\uFFFD\uFFFD' }] };
  const plain = { synced: false, lines: [{ value: 'Hello world' }] };
  const synced = { synced: true, lines: [{ start: 0, value: 'Hello world' }] };
  const enhanced = {
    synced: true,
    lines: [
      {
        start: 0,
        value: 'Hello world',
        words: [
          { start: 0, end: 400, value: 'Hello ' },
          { start: 400, end: 900, value: 'world' },
        ],
      },
    ],
  };

  it('rejects empty, whitespace, and replacement-only lyrics', () => {
    assert.equal(isValidLyrics(null), false);
    assert.equal(isValidLyrics({ synced: false, lines: [] }), false);
    assert.equal(isValidLyrics(corrupt), false);
    assert.equal(lyricsPriorityScore(corrupt), 0);
  });

  it('scores Enhanced > Synced > Plain > Corrupt', () => {
    assert.equal(lyricsPriorityScore(enhanced), 3);
    assert.equal(lyricsPriorityScore(synced), 2);
    assert.equal(lyricsPriorityScore(plain), 1);
    assert.equal(pickBestLyrics([corrupt, plain, synced, enhanced]), enhanced);
    assert.equal(pickBestLyrics([corrupt, plain, synced]), synced);
    assert.equal(pickBestLyrics([corrupt, plain]), plain);
    assert.equal(pickBestLyrics([corrupt]), null);
  });
});
