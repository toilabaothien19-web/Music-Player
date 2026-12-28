/**
 * Ephemeral in-memory HTTP/FTP headers map for direct LAN playback streams
 * (WebDAV Basic Auth, FTP X-Lan-User/X-Lan-Pass, SMB loopback X-Smb-Token).
 * Keeps secrets out of persistent queue storage.
 */
const map = new Map<string, Record<string, string>>();

export function setLanHeaders(uri: string, headers: Record<string, string>): void {
  if (!uri) return;
  if (Object.keys(headers).length === 0) map.delete(uri);
  else map.set(uri, { ...headers });
}

export function getLanHeaders(uri: string): Record<string, string> {
  return map.get(uri) ?? {};
}

export function clearLanHeaders(): void {
  map.clear();
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function encodeBasicAuthHeader(username: string, password: string): string {
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1] ?? 0;
    const b2 = bytes[i + 2] ?? 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += B64[(triple >> 18) & 0x3f];
    out += B64[(triple >> 12) & 0x3f];
    out += i + 1 < bytes.length ? B64[(triple >> 6) & 0x3f] : '=';
    out += i + 2 < bytes.length ? B64[triple & 0x3f] : '=';
  }
  return `Basic ${out}`;
}
