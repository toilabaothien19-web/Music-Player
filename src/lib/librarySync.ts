/**
 * Pure classification helpers for library sync and server scan status/errors.
 * Kept free of React Native / Expo imports so it runs directly under Node tests.
 */
import { sanitizeLogUrl } from './playbackLog';

export type ScanDisplayState =
  | 'loading'
  | 'scanning'
  | 'idle'
  | 'no_permission'
  | 'unsupported'
  | 'offline'
  | 'error';

export interface ClassifiedScanError {
  kind: 'no_permission' | 'unsupported' | 'auth' | 'timeout' | 'offline' | 'network' | 'http';
  code?: number;
  messageKey: string;
  detail: string;
}

export function classifyScanError(err: unknown): ClassifiedScanError {
  const e = (err ?? {}) as {
    code?: unknown;
    network?: unknown;
    name?: unknown;
    message?: unknown;
  };
  const code = typeof e.code === 'number' ? e.code : undefined;
  const network = e.network === true;
  const name = typeof e.name === 'string' ? e.name : '';
  const raw = typeof err === 'string' ? err : typeof e.message === 'string' ? e.message : '';
  const detail = sanitizeLogUrl(raw.trim());

  if (name === 'OfflineError' || /offline/i.test(raw)) {
    return { kind: 'offline', code, messageKey: 'Server is offline', detail };
  }
  if (
    code === 403 ||
    code === 50 ||
    /forbidden|admin|not authorized|permission/i.test(raw)
  ) {
    return {
      kind: 'no_permission',
      code,
      messageKey: 'Server denied scan (HTTP 403: admin permission required)',
      detail,
    };
  }
  if (
    code === 401 ||
    code === 40 ||
    /unauthorized|session expired|wrong username|bad credentials/i.test(raw)
  ) {
    return {
      kind: 'auth',
      code,
      messageKey: 'Authentication error (check server credentials)',
      detail,
    };
  }
  if (
    code === 404 ||
    code === 405 ||
    code === 501 ||
    /not supported|unimplemented|not found/i.test(raw)
  ) {
    return {
      kind: 'unsupported',
      code,
      messageKey: 'Server does not support remote library scan',
      detail,
    };
  }
  if (/too long|timeout|timed out|abort/i.test(raw)) {
    return { kind: 'timeout', code, messageKey: 'Scan request timed out', detail };
  }
  if (typeof code === 'number' && code >= 500) {
    return {
      kind: 'http',
      code,
      messageKey: 'Server error while starting scan (HTTP 5xx)',
      detail,
    };
  }
  if (network || /could not connect|network error|failed to fetch|econnrefused/i.test(raw)) {
    return { kind: 'network', code, messageKey: 'Could not reach server', detail };
  }
  return { kind: 'http', code, messageKey: 'Scan request failed', detail };
}

export function resolveScanDisplayState(input: {
  offline: boolean;
  loading: boolean;
  scan?: {
    scanning?: boolean;
    statusKind?: 'idle' | 'scanning' | 'no_permission' | 'unsupported';
  } | null;
  error?: unknown;
}): ScanDisplayState {
  if (input.offline) return 'offline';
  if (input.loading && !input.scan && !input.error) return 'loading';
  if (input.scan?.scanning) return 'scanning';
  if (input.scan?.statusKind === 'no_permission') return 'no_permission';
  if (input.scan?.statusKind === 'unsupported') return 'unsupported';
  if (input.error) {
    const cls = classifyScanError(input.error);
    if (cls.kind === 'no_permission') return 'no_permission';
    if (cls.kind === 'unsupported') return 'unsupported';
    if (cls.kind === 'offline') return 'offline';
    return 'error';
  }
  return 'idle';
}
