/** Library sync and server scan error classification and non-stuck display states. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { classifyScanError, resolveScanDisplayState } from '@/lib/librarySync';

describe('classifyScanError', () => {
  it('detects admin permission failures (HTTP 403 and Subsonic code 50)', () => {
    assert.equal(classifyScanError({ code: 403, message: 'Network error (403)' }).kind, 'no_permission');
    assert.equal(classifyScanError({ code: 50, message: 'User is not authorized' }).kind, 'no_permission');
    assert.equal(classifyScanError(new Error('Forbidden: admin required')).kind, 'no_permission');
  });

  it('detects auth, unsupported, timeout, offline, 5xx, and network errors', () => {
    assert.equal(classifyScanError({ code: 401, message: 'Session expired' }).kind, 'auth');
    assert.equal(classifyScanError({ code: 40, message: 'Wrong username or password' }).kind, 'auth');
    assert.equal(classifyScanError({ code: 404, message: 'Not found' }).kind, 'unsupported');
    assert.equal(classifyScanError({ code: 501, message: 'Unimplemented' }).kind, 'unsupported');
    assert.equal(classifyScanError(new Error('Server took too long to respond')).kind, 'timeout');
    assert.equal(classifyScanError({ name: 'OfflineError', message: 'offline' }).kind, 'offline');
    assert.equal(classifyScanError({ code: 500, message: 'Internal server error' }).kind, 'http');
    assert.equal(classifyScanError({ network: true, message: 'Could not connect' }).kind, 'network');
  });

  it('redacts secrets in detail messages', () => {
    const res = classifyScanError(new Error('GET http://host/rest/startScan.view?t=secret&s=salt failed'));
    assert.ok(!res.detail.includes('secret'));
    assert.ok(!res.detail.includes('salt'));
    assert.ok(res.detail.includes('t=***'));
    assert.ok(res.detail.includes('s=***'));
  });
});

describe('resolveScanDisplayState', () => {
  it('never stays stuck on loading when offline, error, no_permission, unsupported, or idle', () => {
    assert.equal(resolveScanDisplayState({ offline: true, loading: true }), 'offline');
    assert.equal(resolveScanDisplayState({ offline: false, loading: true }), 'loading');
    assert.equal(
      resolveScanDisplayState({ offline: false, loading: false, scan: { scanning: true } }),
      'scanning',
    );
    assert.equal(
      resolveScanDisplayState({ offline: false, loading: false, scan: { scanning: false, statusKind: 'no_permission' } }),
      'no_permission',
    );
    assert.equal(
      resolveScanDisplayState({ offline: false, loading: false, scan: { scanning: false, statusKind: 'unsupported' } }),
      'unsupported',
    );
    assert.equal(
      resolveScanDisplayState({ offline: false, loading: false, error: { code: 403, message: 'Forbidden' } }),
      'no_permission',
    );
    assert.equal(
      resolveScanDisplayState({ offline: false, loading: false, error: { code: 404, message: 'Not found' } }),
      'unsupported',
    );
    assert.equal(
      resolveScanDisplayState({ offline: false, loading: false, error: new Error('Request timed out') }),
      'error',
    );
    assert.equal(
      resolveScanDisplayState({ offline: false, loading: false, scan: null, error: null }),
      'idle',
    );
  });
});
