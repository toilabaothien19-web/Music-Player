import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseLrc, serializeLrc } from '@/lib/lrc';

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
