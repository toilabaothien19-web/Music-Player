/**
 * Pure playback/connection error classification and 30-line sanitized ring-buffer log.
 * Kept free of React Native / Expo imports so it runs directly under Node tests.
 */

const MAX_LOG_LINES = 30;
let logLines: string[] = [];
const listeners = new Set<() => void>();

export interface ClassifiedPlaybackError {
  code: string;
  /** English i18n key passed through `t()` / `tg()`. */
  messageKey: string;
  detail: string;
}

/**
 * Redacts credentials, tokens, API keys, and passwords from URLs/headers
 * before displaying or copying diagnostics logs.
 */
export function sanitizeLogUrl(text: string): string {
  if (!text) return '';
  return text
    // Strip user:pass@ inside http(s)://...
    .replace(/(https?:\/\/)[^/@\s]+@/gi, '$1')
    // Redact sensitive query parameters
    .replace(/([?&](?:t|p|s|apiKey|api_key|token|password)=)[^&#\s]*/gi, '$1***')
    // Redact Authorization/Token header fragments
    .replace(/(Token=")[^"]*"/gi, '$1***"')
    .replace(/(X-Emby-Token\s*[:=]\s*)[^\s,;]+/gi, '$1***')
    .replace(/(Authorization\s*[:=]\s*)[^\r\n]+/gi, '$1***');
}

export function classifyPlaybackError(
  code: string | undefined,
  rawMessage: string,
): ClassifiedPlaybackError {
  const normCode = (code ?? '').trim().toUpperCase();
  const detail = sanitizeLogUrl((rawMessage || 'Unknown playback error').trim());

  if (normCode === 'HTTP_401' || /\b401\b|unauthorized/i.test(detail)) {
    return {
      code: 'HTTP_401',
      messageKey: 'Server authentication failed (HTTP 401)',
      detail,
    };
  }
  if (normCode === 'HTTP_403' || /\b403\b|forbidden/i.test(detail)) {
    return {
      code: 'HTTP_403',
      messageKey: 'Server denied access (HTTP 403)',
      detail,
    };
  }
  if (normCode === 'HTTP_404' || /\b404\b|not found/i.test(detail)) {
    return {
      code: 'HTTP_404',
      messageKey: 'Audio file not found on server (HTTP 404)',
      detail,
    };
  }
  if (normCode === 'HTTP_5XX' || /\b50[0-4]\b|internal server error|bad gateway|service unavailable/i.test(detail)) {
    return {
      code: 'HTTP_5XX',
      messageKey: 'Server error while streaming (HTTP 5xx)',
      detail,
    };
  }
  if (normCode === 'TIMEOUT' || /timeout|timed out|stalled/i.test(detail)) {
    return {
      code: 'TIMEOUT',
      messageKey: 'Could not connect to server (Timeout)',
      detail,
    };
  }
  if (normCode === 'DNS_ERROR' || /dns|resolve|unknown host|eai_again|name or service|no such host/i.test(detail)) {
    return {
      code: 'DNS_ERROR',
      messageKey: 'Could not resolve server address (DNS)',
      detail,
    };
  }
  if (normCode === 'TLS_ERROR' || /tls|ssl|cert|handshake/i.test(detail)) {
    return {
      code: 'TLS_ERROR',
      messageKey: 'Secure connection failed (TLS/SSL)',
      detail,
    };
  }
  if (normCode === 'DECODE_ERROR' || /decode|codec|probe|symphonia|dsd|unsupported format/i.test(detail)) {
    return {
      code: 'DECODE_ERROR',
      messageKey: 'Could not decode audio stream',
      detail,
    };
  }
  if (normCode === 'SINK_ERROR' || /sink|audiotrack|aaudio|usbdevfs|urb/i.test(detail)) {
    return {
      code: 'SINK_ERROR',
      messageKey: 'Could not open audio output',
      detail,
    };
  }
  return {
    code: normCode || 'NETWORK_ERROR',
    messageKey: 'Could not connect to server',
    detail,
  };
}

function clockStamp(date = new Date()): string {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function appendPlaybackLog(line: string, now?: Date): void {
  const clean = sanitizeLogUrl(line.trim());
  if (!clean) return;
  const entry = `[${clockStamp(now)}] ${clean}`;
  logLines = [...logLines.slice(-(MAX_LOG_LINES - 1)), entry];
  for (const fn of listeners) fn();
}

export function getPlaybackLogs(): string[] {
  return [...logLines];
}

export function clearPlaybackLogs(): void {
  logLines = [];
  for (const fn of listeners) fn();
}

export function subscribePlaybackLogs(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function mergeSanitizedLogs(jsLogs: string[], rustLogs: string[]): string[] {
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...rustLogs, ...jsLogs]) {
    const clean = sanitizeLogUrl(raw.trim());
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    merged.push(clean);
  }
  return merged.slice(-MAX_LOG_LINES);
}
