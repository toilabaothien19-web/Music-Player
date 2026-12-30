/**
 * Lightweight reachability & route diagnostics for server URLs (LAN, Tailscale,
 * Public / Cloudflare Tunnel).
 *
 * Used by the AppDrawer connection check button and ConnectionProbeSheet so
 * users can immediately tell whether a server is reachable, blocked by auth,
 * offline on mobile data, stuck on Tailscale/VPN, or hitting DNS/TLS/tunnel
 * errors.
 */
import * as Network from 'expo-network';

import { CLIENT_NAME, type SubsonicAuth } from '@/api/subsonic';
import { isLanUrl, normalizeUrl } from '@/lib/serverUrls';

export type RouteKind = 'lan' | 'tailscale' | 'public';

export type ProbeStatus = 'ok' | 'auth_error' | 'blocked' | 'unreachable';

export type ProbeFailureKind =
  | 'offline'
  | 'lan_off_network'
  | 'tailscale_down'
  | 'dns'
  | 'tls'
  | 'timeout'
  | 'server_5xx'
  | 'auth'
  | 'http_error'
  | 'network';

export interface NetworkContext {
  connected: boolean;
  networkType: string;
  isWifi: boolean;
  isCellular: boolean;
  isVpn: boolean;
}

export interface UrlProbeResult {
  url: string;
  host: string;
  routeKind: RouteKind;
  active: boolean;
  status: ProbeStatus;
  latencyMs: number | null;
  httpStatus?: number;
  failureKind?: ProbeFailureKind;
  detail?: string;
}

export interface ConnectionProbeReport {
  checkedAt: number;
  network: NetworkContext;
  results: UrlProbeResult[];
  summaryStatus: 'ok' | 'degraded' | 'offline';
  primaryResult: UrlProbeResult | null;
}

const TAILSCALE_IP_RE = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/;
const LAN_SUFFIX_RE = /\.(lan|home|internal|home\.arpa)$/i;

function extractHost(url: string): string {
  const m = url.match(/^https?:\/\/(?:\[([^\]]+)\]|([^/:?#]+))/i);
  return (m?.[1] ?? m?.[2] ?? url).toLowerCase();
}

export function classifyRouteKind(rawUrl: string): RouteKind {
  const normalized = normalizeUrl(rawUrl);
  const host = extractHost(normalized);
  if (TAILSCALE_IP_RE.test(host) || host.endsWith('.ts.net')) {
    return 'tailscale';
  }
  if (isLanUrl(normalized) || LAN_SUFFIX_RE.test(host)) {
    return 'lan';
  }
  return 'public';
}

export async function readNetworkContext(): Promise<NetworkContext> {
  try {
    const s = await Network.getNetworkStateAsync();
    const isWifi = s.type === Network.NetworkStateType.WIFI;
    const isCellular = s.type === Network.NetworkStateType.CELLULAR;
    const isVpn = s.type === Network.NetworkStateType.VPN;
    const connected =
      s.isConnected !== false &&
      s.type !== Network.NetworkStateType.NONE &&
      (s.isInternetReachable ?? s.isConnected ?? true);
    let networkType = 'Unknown';
    if (!connected || s.type === Network.NetworkStateType.NONE) networkType = 'Offline';
    else if (isWifi) networkType = 'Wi-Fi';
    else if (isCellular) networkType = 'Mobile data';
    else if (isVpn) networkType = 'VPN';
    else if (s.type === Network.NetworkStateType.ETHERNET) networkType = 'Ethernet';
    return { connected, networkType, isWifi, isCellular, isVpn };
  } catch {
    return {
      connected: true,
      networkType: 'Unknown',
      isWifi: false,
      isCellular: false,
      isVpn: false,
    };
  }
}

function classifyFetchError(
  err: unknown,
  aborted: boolean,
  routeKind: RouteKind,
  network: NetworkContext,
): ProbeFailureKind {
  if (!network.connected) return 'offline';
  if (aborted) {
    if (routeKind === 'lan' && network.isCellular) return 'lan_off_network';
    if (routeKind === 'tailscale') return 'tailscale_down';
    return 'timeout';
  }
  const msg = String(err instanceof Error ? err.message : err).toLowerCase();
  if (/ssl|tls|cert|handshake|trust anchor|pkix|x509/.test(msg)) return 'tls';
  if (/enotfound|unknownhost|unable to resolve|getaddrinfo|dns|no address associated/.test(msg)) {
    return routeKind === 'tailscale' ? 'tailscale_down' : 'dns';
  }
  if (/timed? ?out|abort/.test(msg)) {
    if (routeKind === 'lan' && network.isCellular) return 'lan_off_network';
    if (routeKind === 'tailscale') return 'tailscale_down';
    return 'timeout';
  }
  if (routeKind === 'lan' && network.isCellular) return 'lan_off_network';
  if (routeKind === 'tailscale') return 'tailscale_down';
  return 'network';
}

function hexEncodeUtf8(str: string): string {
  let out = '';
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80) {
      out += code.toString(16).padStart(2, '0');
    } else {
      out += encodeURIComponent(str[i])
        .split('%')
        .filter(Boolean)
        .map((p) => p.toLowerCase())
        .join('');
    }
  }
  return out;
}

function buildSubsonicPingUrl(baseUrl: string, auth: SubsonicAuth): string {
  const params = auth.apiKey
    ? new URLSearchParams({
        apiKey: auth.apiKey,
        v: '1.16.1',
        c: CLIENT_NAME,
        f: 'json',
      })
    : auth.password !== undefined
      ? new URLSearchParams({
          u: auth.username,
          p: `enc:${hexEncodeUtf8(auth.password)}`,
          v: '1.16.1',
          c: CLIENT_NAME,
          f: 'json',
        })
      : new URLSearchParams({
          u: auth.username,
          t: auth.token,
          s: auth.salt,
          v: '1.16.1',
          c: CLIENT_NAME,
          f: 'json',
        });
  return `${baseUrl}/rest/ping.view?${params.toString()}`;
}

export async function probeSingleUrl(
  rawUrl: string,
  auth: SubsonicAuth | null,
  network: NetworkContext,
  timeoutMs = 4500,
): Promise<UrlProbeResult> {
  const baseUrl = normalizeUrl(rawUrl);
  const host = extractHost(baseUrl);
  const routeKind = classifyRouteKind(baseUrl);
  const active =
    !!auth && normalizeUrl(auth.serverUrl).toLowerCase() === baseUrl.toLowerCase();

  if (!network.connected) {
    return {
      url: baseUrl,
      host,
      routeKind,
      active,
      status: 'unreachable',
      latencyMs: null,
      failureKind: 'offline',
    };
  }

  const controller = new AbortController();
  let abortedByTimeout = false;
  const timer = setTimeout(() => {
    abortedByTimeout = true;
    controller.abort();
  }, timeoutMs);
  const started = Date.now();

  try {
    if (auth?.serverType === 'jellyfin') {
      const pubRes = await fetch(`${baseUrl}/System/Info/Public`, {
        method: 'GET',
        signal: controller.signal,
      });
      const latencyMs = Math.max(1, Date.now() - started);
      if (pubRes.status >= 500) {
        return {
          url: baseUrl,
          host,
          routeKind,
          active,
          status: 'blocked',
          latencyMs,
          httpStatus: pubRes.status,
          failureKind: 'server_5xx',
        };
      }
      if (pubRes.status === 401 || pubRes.status === 403) {
        return {
          url: baseUrl,
          host,
          routeKind,
          active,
          status: 'auth_error',
          latencyMs,
          httpStatus: pubRes.status,
          failureKind: 'auth',
        };
      }
      if (!pubRes.ok) {
        return {
          url: baseUrl,
          host,
          routeKind,
          active,
          status: 'blocked',
          latencyMs,
          httpStatus: pubRes.status,
          failureKind: 'http_error',
          detail: `HTTP ${pubRes.status}`,
        };
      }
      if (auth.jfToken) {
        const meRes = await fetch(`${baseUrl}/Users/Me`, {
          method: 'GET',
          headers: { 'X-Emby-Token': auth.jfToken },
          signal: controller.signal,
        });
        if (meRes.status === 401 || meRes.status === 403) {
          return {
            url: baseUrl,
            host,
            routeKind,
            active,
            status: 'auth_error',
            latencyMs,
            httpStatus: meRes.status,
            failureKind: 'auth',
          };
        }
        if (meRes.status >= 500) {
          return {
            url: baseUrl,
            host,
            routeKind,
            active,
            status: 'blocked',
            latencyMs,
            httpStatus: meRes.status,
            failureKind: 'server_5xx',
          };
        }
      }
      return {
        url: baseUrl,
        host,
        routeKind,
        active,
        status: 'ok',
        latencyMs,
        httpStatus: pubRes.status,
      };
    }

    if (auth) {
      const pingUrl = buildSubsonicPingUrl(baseUrl, auth);
      const res = await fetch(pingUrl, {
        method: 'GET',
        signal: controller.signal,
      });
      const latencyMs = Math.max(1, Date.now() - started);
      if (res.status >= 500) {
        return {
          url: baseUrl,
          host,
          routeKind,
          active,
          status: 'blocked',
          latencyMs,
          httpStatus: res.status,
          failureKind: 'server_5xx',
        };
      }
      if (res.status === 401 || res.status === 403) {
        return {
          url: baseUrl,
          host,
          routeKind,
          active,
          status: 'auth_error',
          latencyMs,
          httpStatus: res.status,
          failureKind: 'auth',
        };
      }
      if (!res.ok) {
        return {
          url: baseUrl,
          host,
          routeKind,
          active,
          status: 'blocked',
          latencyMs,
          httpStatus: res.status,
          failureKind: 'http_error',
          detail: `HTTP ${res.status}`,
        };
      }
      try {
        const json = (await res.json()) as {
          'subsonic-response'?: {
            status?: string;
            error?: { code?: number; message?: string };
          };
        };
        const body = json['subsonic-response'];
        if (body?.status === 'failed') {
          const code = body.error?.code ?? 0;
          if (code === 40 || code === 41 || code === 44) {
            return {
              url: baseUrl,
              host,
              routeKind,
              active,
              status: 'auth_error',
              latencyMs,
              httpStatus: res.status,
              failureKind: 'auth',
              detail: body.error?.message,
            };
          }
          return {
            url: baseUrl,
            host,
            routeKind,
            active,
            status: 'blocked',
            latencyMs,
            httpStatus: res.status,
            failureKind: 'http_error',
            detail: body.error?.message,
          };
        }
      } catch {
        // Non-JSON 200 response (e.g., reverse proxy HTML page)
      }
      return {
        url: baseUrl,
        host,
        routeKind,
        active,
        status: 'ok',
        latencyMs,
        httpStatus: res.status,
      };
    }

    // Arbitrary URL quick check (no profile auth attached).
    const res = await fetch(baseUrl, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
    });
    const latencyMs = Math.max(1, Date.now() - started);
    if (res.status >= 500) {
      return {
        url: baseUrl,
        host,
        routeKind,
        active: false,
        status: 'blocked',
        latencyMs,
        httpStatus: res.status,
        failureKind: 'server_5xx',
      };
    }
    if (res.status === 401 || res.status === 403) {
      return {
        url: baseUrl,
        host,
        routeKind,
        active: false,
        status: 'auth_error',
        latencyMs,
        httpStatus: res.status,
        failureKind: 'auth',
      };
    }
    if (res.status >= 400) {
      return {
        url: baseUrl,
        host,
        routeKind,
        active: false,
        status: 'blocked',
        latencyMs,
        httpStatus: res.status,
        failureKind: 'http_error',
        detail: `HTTP ${res.status}`,
      };
    }
    return {
      url: baseUrl,
      host,
      routeKind,
      active: false,
      status: 'ok',
      latencyMs,
      httpStatus: res.status,
    };
  } catch (err) {
    const failureKind = classifyFetchError(err, abortedByTimeout, routeKind, network);
    const detail = err instanceof Error ? err.message : String(err);
    return {
      url: baseUrl,
      host,
      routeKind,
      active,
      status: 'unreachable',
      latencyMs: null,
      failureKind,
      detail: abortedByTimeout ? undefined : detail,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function probeActiveServer(
  auth: SubsonicAuth | null,
  timeoutMs = 4500,
): Promise<ConnectionProbeReport> {
  const network = await readNetworkContext();
  if (!auth) {
    return {
      checkedAt: Date.now(),
      network,
      results: [],
      summaryStatus: network.connected ? 'ok' : 'offline',
      primaryResult: null,
    };
  }

  const seen = new Set<string>();
  const urls: string[] = [];
  for (const raw of [auth.serverUrl, ...(auth.urls ?? [])]) {
    if (!raw?.trim()) continue;
    const norm = normalizeUrl(raw);
    const key = norm.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    urls.push(norm);
  }

  const results = await Promise.all(
    urls.map((u) => probeSingleUrl(u, auth, network, timeoutMs)),
  );
  const okCount = results.filter((r) => r.status === 'ok').length;
  const primaryResult =
    results.find((r) => r.active) ??
    results.find((r) => r.status === 'ok') ??
    results[0] ??
    null;

  let summaryStatus: ConnectionProbeReport['summaryStatus'] = 'offline';
  if (okCount === results.length && results.length > 0) {
    summaryStatus = 'ok';
  } else if (okCount > 0 || results.some((r) => r.status === 'auth_error')) {
    summaryStatus = 'degraded';
  }

  return {
    checkedAt: Date.now(),
    network,
    results,
    summaryStatus,
    primaryResult,
  };
}
