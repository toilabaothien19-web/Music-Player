/** Unit tests for offline Japanese Kana → Romaji conversion and lyrics priority scoring. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { hasJapaneseKana, kanaToRomaji } from '@/lib/japaneseRomaji';
import { isValidLyrics, lyricsPriorityScore, pickBestLyrics } from '@/lib/lyricsQuality';

describe('japaneseRomaji', () => {
  it('converts Hiragana and Katakana accurately including digraphs, sokuon, chouonpu, and n', () => {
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
  });

  it('preserves Kanji/ASCII inside mixed lines', () => {
    assert.equal(kanaToRomaji('東京のひかり'), '東京nohika' + 'ri');
    assert.equal(kanaToRomaji('Hello さくら'), 'Hello sakura');
  });

  it('returns empty string for non-Japanese or Kanji-only lines', () => {
    assert.equal(hasJapaneseKana('Hello World'), false);
    assert.equal(kanaToRomaji('Hello World'), '');
    assert.equal(kanaToRomaji('Xin chào Việt Nam'), '');
    assert.equal(kanaToRomaji('12345'), '');
    assert.equal(kanaToRomaji(''), '');
    assert.equal(kanaToRomaji('東京'), '');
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
