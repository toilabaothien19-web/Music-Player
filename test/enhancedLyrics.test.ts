import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseLrc, serializeLrc } from '@/lib/lrc';
import { hasDuetVoices, normalizeLyricVoices, stripVoicePrefix } from '@/lib/lyricWords';

describe('Enhanced & bilingual LRC', () => {
  it('pairs consecutive identical timestamps into bilingual translation lines', () => {
    const lrc = [
      '[offset:100]',
      '[00:01.00]<00:01.00>Hello <00:01.50>world<00:02.25>',
      '[00:01.00]Xin chào thế giới',
      '[00:05.00]Second line',
    ].join('\n');

    const parsed = parseLrc(lrc);
    assert.ok(parsed?.synced);
    assert.equal(parsed.lines.length, 2);
    assert.equal(parsed.lines[0].start, 900);
    assert.equal(parsed.lines[0].value, 'Hello world');
    assert.equal(parsed.lines[0].translation, 'Xin chào thế giới');
    assert.equal(parsed.lines[0].words?.length, 2);
    assert.equal(parsed.lines[0].words?.[0].start, 900);
    assert.equal(parsed.lines[0].words?.[1].end, 2150);
    assert.equal(parsed.lines[1].start, 4900);
    assert.equal(parsed.lines[1].translation, undefined);
  });

  it('round-trips bilingual enhanced LRC through serializeLrc', () => {
    const input =
      '[00:10.00]<00:10.00>夜に<00:10.60>駆ける<00:11.40>\n[00:10.00]Racing into the night';
    const parsed = parseLrc(input);
    assert.ok(parsed);
    assert.equal(serializeLrc(parsed), input);
  });
});

describe('Duet & backing voice prefixes', () => {
  it('strips v1:, v2:, V3:, bg:, and [bg:...] cleanly while preserving word timestamps', () => {
    const lrc = [
      '[00:01.00]<00:01.00>v1: <00:01.20>Hello <00:01.60>world<00:02.10>',
      '[00:03.00]V2: <00:03.10>Answer <00:03.60>back<00:04.00>',
      '[00:03.00]V3: Harmony line',
      '[00:05.00]bg: <00:05.00>Ooh <00:05.40>yeah<00:05.80>',
      '[00:06.00][bg: <00:06.00>Fade <00:06.40>out<00:06.80>]',
    ].join('\n');

    const parsed = parseLrc(lrc)!;
    assert.equal(parsed.lines.length, 5);

    // v1 standalone timed prefix token dropped, real word timestamps preserved
    assert.equal(parsed.lines[0].voice, 'v1');
    assert.equal(parsed.lines[0].value, 'Hello world');
    assert.deepEqual(
      parsed.lines[0].words?.map((w) => [w.start, w.end, w.value]),
      [
        [1200, undefined, 'Hello '],
        [1600, 2100, 'world'],
      ],
    );
    assert.equal(parsed.lines[0].words?.map((w) => w.value).join(''), parsed.lines[0].value);

    // V2 prefix before first word timestamp
    assert.equal(parsed.lines[1].voice, 'v2');
    assert.equal(parsed.lines[1].value, 'Answer back');
    assert.deepEqual(
      parsed.lines[1].words?.map((w) => [w.start, w.end, w.value]),
      [
        [3100, undefined, 'Answer '],
        [3600, 4000, 'back'],
      ],
    );

    // V3 maps to v2
    assert.equal(parsed.lines[2].voice, 'v2');
    assert.equal(parsed.lines[2].value, 'Harmony line');

    // bg: and [bg:...] keep backing lines separate from duet/lead
    assert.equal(parsed.lines[3].isBacking, true);
    assert.equal(parsed.lines[3].value, 'Ooh yeah');
    assert.equal(parsed.lines[3].words?.map((w) => w.value).join(''), 'Ooh yeah');

    assert.equal(parsed.lines[4].isBacking, true);
    assert.equal(parsed.lines[4].value, 'Fade out');
    assert.equal(parsed.lines[4].words?.map((w) => w.value).join(''), 'Fade out');
  });

  it('keeps simultaneous v1 and v2 lines separate instead of merging as translation', () => {
    const parsed = parseLrc('[00:10.00]v1: First singer\n[00:10.00]v2: Second singer')!;
    assert.equal(parsed.lines.length, 2);
    assert.equal(parsed.lines[0].voice, 'v1');
    assert.equal(parsed.lines[0].value, 'First singer');
    assert.equal(parsed.lines[0].translation, undefined);
    assert.equal(parsed.lines[1].voice, 'v2');
    assert.equal(parsed.lines[1].value, 'Second singer');
  });

  it('detects hasDuetVoices accurately for solo, backing-only, and duet tracks', () => {
    const solo = normalizeLyricVoices(parseLrc('[00:01.00]v1: Only one\n[00:02.00]v1: Still solo')!);
    assert.equal(hasDuetVoices(solo.lines), false);

    const backingOnly = normalizeLyricVoices(
      parseLrc('[00:01.00]v1: Lead\n[00:02.00]bg: Ooh')!,
    );
    assert.equal(hasDuetVoices(backingOnly.lines), false);

    const duet = normalizeLyricVoices(
      parseLrc('[00:01.00]v1: Line A\n[00:02.00]v2: Line B')!,
    );
    assert.equal(hasDuetVoices(duet.lines), true);

    const inline = stripVoicePrefix('v2: Hello world', [
      { start: 500, end: 1000, value: 'v2: Hello ' },
      { start: 1000, end: 1500, value: 'world' },
    ]);
    assert.equal(inline.voice, 'v2');
    assert.equal(inline.value, 'Hello world');
    assert.equal(inline.words?.[0].start, 500);
    assert.equal(inline.words?.[0].value, 'Hello ');
  });
});
