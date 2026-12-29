/** Telling profiles apart, and which of them is the one signed in. */
import type { SubsonicAuth } from '@/api/subsonic';
import { primaryUrl } from '@/lib/serverUrls';
import type { OfflineSource, Profile } from '@/store/auth';

/**
 * The key a set of folders is cached under. Sorted, so the same folders picked
 * in a different order are the same catalog, and a single folder keys exactly
 * as it did when there could only be one: the catalogs already on disk stay
 * valid.
 */
export function folderSetKey(uris: string[]): string {
  return [...uris].sort().join('|');
}

/** Lowercase the scheme and host, drop a trailing slash. Path and user stay. */
export function canonicalServerUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, '');
  const m = /^(https?):\/\/([^/?#]+)(.*)$/i.exec(trimmed);
  if (!m) return trimmed;
  return `${m[1].toLowerCase()}://${m[2].toLowerCase()}${m[3]}`;
}

/**
 * `url|username` with a stable URL. The username is everything after the last
 * `|`, so a pipe inside a URL is not treated as the account.
 */
export function canonicalServerKey(key: string): string {
  if (!key || key === 'all' || key === 'local') return key;
  const bar = key.lastIndexOf('|');
  if (bar <= 0) return key;
  return `${canonicalServerUrl(key.slice(0, bar))}|${key.slice(bar + 1)}`;
}

export function sameServerKey(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return a === b;
  return canonicalServerKey(a) === canonicalServerKey(b);
}

export function serverKeyListed(keys: readonly string[], key: string): boolean {
  return keys.some((k) => sameServerKey(k, key));
}

/**
 * Stable id for a saved server account. Same shape as a profile's storage
 * scope (`primary URL|username`), including Jellyfin, so a second active
 * server is not confused with the one signed in. Alternative URLs of the
 * same account stay one key. Scheme, host, and a trailing slash do not.
 */
export function serverProfileKey(
  auth: Pick<SubsonicAuth, 'serverUrl' | 'username' | 'urls' | 'scopeUrl'>,
): string {
  return canonicalServerKey(`${primaryUrl(auth)}|${auth.username}`);
}

export function same(a: Profile, b: Profile): boolean {
  if (a._type === 'offline' && b._type === 'offline') {
    return a.name === b.name;
  }
  if (a._type === 'server' && b._type === 'server') {
    if (a.username !== b.username) return false;
    if (primaryUrl(a) === primaryUrl(b)) return true;
    // Signing in again through an alternative URL of the same account (the
    // remote one while away from home, say) is the SAME profile. Matching only
    // by primary URL forked a duplicate whose scope id is different, so its
    // settings, pins and covers all looked wiped.
    const au = a.urls ?? [a.serverUrl];
    const bu = b.urls ?? [b.serverUrl];
    return au.some((u) => bu.includes(u));
  }
  return false;
}

export function sameSource(a: OfflineSource, b: OfflineSource): boolean {
  if (a.mode === 'folder' && b.mode === 'folder') {
    return folderSetKey(a.uris) === folderSetKey(b.uris);
  }
  return a.mode === b.mode;
}

/**
 * Is this the profile in use? A server one compares the way profiles are, so an
 * alternative URL of the same account still counts as itself. The local one has
 * no account: it is `offline` with no `auth`, reading that profile's source.
 */
export function isActiveProfile(
  profile: Profile,
  s: { auth: SubsonicAuth | null; offline: boolean; offlineSource: OfflineSource | null },
): boolean {
  if (profile._type === 'server') return !!s.auth && same({ ...s.auth, _type: 'server' }, profile);
  if (s.auth || !s.offline) return false;
  return !s.offlineSource || sameSource(profile.source, s.offlineSource);
}

/**
 * The session and the profiles after changing the account `of`: its entry in
 * the list, and the session only while it is that account's.
 */
export function accountChanged(
  auth: SubsonicAuth | null,
  profiles: Profile[],
  of: SubsonicAuth,
  change: (a: SubsonicAuth) => Partial<SubsonicAuth>,
): { auth: SubsonicAuth | null; profiles: Profile[] } {
  const who: Profile = { ...of, _type: 'server' };
  return {
    auth: auth && same({ ...auth, _type: 'server' }, who) ? { ...auth, ...change(auth) } : auth,
    profiles: profiles.map((p) => (p._type === 'server' && same(p, who) ? { ...p, ...change(p) } : p)),
  };
}

export interface ProfileRemovalPlan {
  wasActive: boolean;
  remaining: Profile[];
  nextProfile: Profile | null;
  nextRoute: 'stay' | 'switch' | 'login';
}

/**
 * Computes the next profile and navigation target after removing `profile`.
 * Pure so deletion transitions can be tested directly in Node.
 */
export function planProfileRemoval(
  profile: Profile,
  state: {
    auth: SubsonicAuth | null;
    offline: boolean;
    offlineSource: OfflineSource | null;
    profiles: Profile[];
  },
): ProfileRemovalPlan {
  const wasActive = isActiveProfile(profile, state);
  const remaining = state.profiles.filter((p) => !same(p, profile));
  if (!wasActive) {
    return { wasActive: false, remaining, nextProfile: null, nextRoute: 'stay' };
  }
  if (remaining.length > 0) {
    return { wasActive: true, remaining, nextProfile: remaining[0], nextRoute: 'switch' };
  }
  return { wasActive: true, remaining: [], nextProfile: null, nextRoute: 'login' };
}

