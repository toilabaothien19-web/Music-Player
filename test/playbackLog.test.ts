/** URL secret redaction, error classification, and 30-line playback log ring buffer. */
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import {
  appendPlaybackLog,
  classifyPlaybackError,
  clearPlaybackLogs,
  getPlaybackLogs,
  mergeSanitizedLogs,
  sanitizeLogUrl,
} from '@/lib/playbackLog';

describe('sanitizeLogUrl', () => {
  it('redacts Subsonic, Jellyfin, and header secrets', () => {
    const sub = 'http://admin:secretpass@192.168.1.10:4533/rest/stream.view?u=admin&t=deadbeef&s=mysalt&p=enc:123&id=99';
    const outSub = sanitizeLogUrl(sub);
    assert.ok(!outSub.includes('secretpass'));
    assert.ok(!outSub.includes('deadbeef'));
    assert.ok(!outSub.includes('mysalt'));
    assert.ok(!outSub.includes('enc:123'));
    assert.ok(outSub.includes('t=***'));
    assert.ok(outSub.includes('s=***'));
    assert.ok(outSub.includes('p=***'));
    assert.ok(outSub.includes('id=99'));

    const jf = 'https://jf.example/Audio/42/stream?static=true&ApiKey=topsecret&api_key=legacysecret';
    const outJf = sanitizeLogUrl(jf);
    assert.ok(!outJf.includes('topsecret'));
    assert.ok(!outJf.includes('legacysecret'));
    assert.ok(outJf.includes('ApiKey=***'));
    assert.ok(outJf.includes('api_key=***'));
    assert.ok(outJf.includes('static=true'));

    const hdr = 'Authorization: MediaBrowser Token="abc123" X-Emby-Token: xyz789';
    const outHdr = sanitizeLogUrl(hdr);
    assert.ok(!outHdr.includes('abc123'));
    assert.ok(!outHdr.includes('xyz789'));
    assert.ok(outHdr.includes('Authorization: ***'));
  });
});

describe('classifyPlaybackError', () => {
  it('maps explicit error codes and message patterns', () => {
    assert.equal(classifyPlaybackError('HTTP_401', 'nope').messageKey, 'Server authentication failed (HTTP 401)');
    assert.equal(classifyPlaybackError(undefined, 'HTTP 403 Forbidden').code, 'HTTP_403');
    assert.equal(classifyPlaybackError('HTTP_404', 'missing').code, 'HTTP_404');
    assert.equal(classifyPlaybackError('HTTP_5XX', '502 Bad Gateway').code, 'HTTP_5XX');
    assert.equal(classifyPlaybackError(undefined, 'Request timed out').code, 'TIMEOUT');
    assert.equal(classifyPlaybackError('DNS_ERROR', 'failed to resolve host').code, 'DNS_ERROR');
    assert.equal(classifyPlaybackError(undefined, 'TLS handshake failed').code, 'TLS_ERROR');
    assert.equal(classifyPlaybackError('DECODE_ERROR', 'Symphonia probe failed').code, 'DECODE_ERROR');
    assert.equal(classifyPlaybackError('SINK_ERROR', 'AudioTrack init failed').code, 'SINK_ERROR');
    assert.equal(classifyPlaybackError(undefined, 'connection reset').code, 'NETWORK_ERROR');
  });
});

describe('playback log ring buffer', () => {
  beforeEach(() => clearPlaybackLogs());

  it('caps at 30 entries and sanitizes secrets', () => {
    const fixed = new Date('2026-12-28T07:05:09Z');
    for (let i = 1; i <= 35; i++) {
      appendPlaybackLog(`event ${i} http://host/stream?apiKey=secret${i}`, fixed);
    }
    const logs = getPlaybackLogs();
    assert.equal(logs.length, 30);
    assert.ok(logs[0].includes('event 6'));
    assert.ok(logs[29].includes('event 35'));
    assert.ok(logs.every((l) => !l.includes('secret')));
    assert.ok(logs.every((l) => l.includes('apiKey=***')));
  });

  it('merges JS and Rust logs with deduplication capped at 30', () => {
    const merged = mergeSanitizedLogs(
      ['line A', 'http://h?token=abc'],
      ['line A', 'line B'],
    );
    assert.deepEqual(merged, ['line A', 'line B', 'http://h?token=***']);
  });
});
