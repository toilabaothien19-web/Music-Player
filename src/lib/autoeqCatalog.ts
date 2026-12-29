/**
 * Headphone catalog for Parametric EQ.
 *
 * The phone ships with a short offline pack (`autoeqBundled.ts`, real
 * AutoEq `ParametricEQ` text). Opening the picker also reads the AutoEq
 * results index, cached for seven days, so older models can be downloaded
 * one preset at a time. A custom INDEX.md or community JSON URL is merged
 * on top and is not tied to that one repository.
 *
 * The text is applied by `importAutoEq` in the audiophile store, which
 * already parses AutoEQ and Squiglink / EqualizerAPO lines.
 */
import { BUNDLED_HEADPHONES, type BundledAutoEq } from '@/lib/autoeqBundled';

export const DEFAULT_AUTOEQ_INDEX_URL =
  'https://raw.githubusercontent.com/jaakkopasanen/AutoEq/master/results/INDEX.md';

export const SQUIGLINK_URL = 'https://squig.link/';
export const AUTOEQ_APP_URL = 'https://autoeq.app/';

/** How long a downloaded index or preset stays fresh. */
export const AUTOEQ_CACHE_MS = 7 * 24 * 60 * 60 * 1000;

const INDEX_MAX_CHARS = 5_000_000;
const PRESET_MAX_CHARS = 256_000;

export interface CatalogEntry {
  /** Stable id. For AutoEq rows this is the decoded results path. */
  id: string;
  name: string;
  /** Who measured it, plus the rig when the index says so. */
  source: string;
  origin: 'bundled' | 'index' | 'custom';
  /** EqualizerAPO text, when it is already on the device. */
  preset?: string;
  /** Folder or file URL used when `preset` is missing. */
  presetUrl?: string;
}

export interface CatalogSnapshot {
  entries: CatalogEntry[];
  bundledCount: number;
  remoteCount: number;
  customCount: number;
  fromCache: boolean;
  /** True when the network failed and an older index was used. */
  stale: boolean;
  error?: string;
}

export function isHttpUrl(url: string): boolean {
  try {
    const protocol = new URL(url.trim()).protocol;
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function decodeEntities(value: string): string {
  return value
    .replace(/&/g, '&')
    .replace(/"/g, '"')
    .replace(/&#39;|'/g, "'")
    .replace(/</g, '<')
    .replace(/>/g, '>');
}

/** Directory that holds an INDEX.md, so relative result links resolve. */
export function indexDirectory(indexUrl: string): string {
  const clean = indexUrl.trim().split('?')[0] ?? indexUrl;
  return clean.replace(/\/[^/]*$/, '/');
}

/**
 * AutoEq stores the parametric file as `{model} ParametricEQ.txt` inside the
 * result folder. Older mirrors sometimes use a bare `ParametricEQ.txt`.
 */
export function parametricEqUrls(folderOrFileUrl: string): string[] {
  const folder = folderOrFileUrl.replace(/\/$/, '');
  if (/parametric\s*eq\.txt$/i.test(safeDecode(folder.split('/').pop() ?? ''))) {
    return [folder];
  }
  const leaf = safeDecode(folder.split('/').pop() ?? '');
  const named = `${folder}/${encodeURIComponent(`${leaf} ParametricEQ.txt`)}`;
  return [named, `${folder}/ParametricEQ.txt`];
}

export function bundledCatalogEntries(): CatalogEntry[] {
  return BUNDLED_HEADPHONES.map((row) => bundledToEntry(row));
}

function bundledToEntry(row: BundledAutoEq): CatalogEntry {
  const source = row.rig ? `${row.source} · ${row.rig}` : row.source;
  return {
    id: row.id,
    name: row.name,
    source,
    origin: 'bundled',
    preset: row.preset,
  };
}

/** One bullet from an AutoEq-style INDEX.md. */
export function parseAutoEqIndex(markdown: string, indexUrl: string): CatalogEntry[] {
  const base = indexDirectory(indexUrl);
  const out: CatalogEntry[] = [];
  const lineRe = /^- \[([^\]]+)\]\(([^)\s]+)\)(?:\s+by\s+(.+))?$/;
  for (const raw of markdown.split(/\r?\n/)) {
    const match = raw.trim().match(lineRe);
    if (!match) continue;
    const name = decodeEntities(match[1]!.trim());
    const href = match[2]!.trim();
    const source = decodeEntities((match[3] ?? 'AutoEq').trim()) || 'AutoEq';
    const relative = href.replace(/^\.\//, '');
    const folder = /^https?:\/\//i.test(href) ? href.replace(/\/$/, '') : `${base}${relative}`;
    const id = safeDecode(relative);
    out.push({
      id,
      name,
      source,
      origin: 'index',
      presetUrl: folder,
    });
  }
  return out;
}

function num(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number.parseFloat(value) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

/** Turns a community filter list into the text `importAutoEq` already reads. */
export function filtersToAutoEqText(preamp: number, filters: unknown[]): string | null {
  const lines = [`Preamp: ${preamp} dB`];
  filters.forEach((filter, index) => {
    if (!filter || typeof filter !== 'object') return;
    const row = filter as Record<string, unknown>;
    const type = String(row.type ?? row.Type ?? 'PK').toUpperCase();
    const freq = num(row.fc ?? row.freq ?? row.frequency ?? row.Fc, NaN);
    if (!Number.isFinite(freq)) return;
    const gain = num(row.gain ?? row.Gain, 0);
    const q = num(row.q ?? row.Q, 0.707);
    const on = row.enabled === false || row.Enabled === false ? 'OFF' : 'ON';
    lines.push(`Filter ${index + 1}: ${on} ${type} Fc ${freq} Hz Gain ${gain} dB Q ${q}`);
  });
  return lines.length > 1 ? lines.join('\n') : null;
}

function entryFromJson(value: unknown, index: number): CatalogEntry | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  const name = typeof row.name === 'string' ? row.name.trim() : '';
  if (!name) return null;
  const source =
    (typeof row.source === 'string' && row.source.trim()) ||
    (typeof row.measurement === 'string' && row.measurement.trim()) ||
    'Custom';
  const presetText =
    (typeof row.preset === 'string' && row.preset) ||
    (typeof row.text === 'string' && row.text) ||
    (typeof row.eq === 'string' && row.eq) ||
    '';
  const urlRaw =
    (typeof row.url === 'string' && row.url) ||
    (typeof row.presetUrl === 'string' && row.presetUrl) ||
    (typeof row.href === 'string' && row.href) ||
    '';
  const url = urlRaw.trim();
  let preset = presetText.trim();
  if (!preset && Array.isArray(row.filters)) {
    preset = filtersToAutoEqText(num(row.preamp ?? row.preampDb, 0), row.filters) ?? '';
  }
  if (!preset && !url) return null;
  if (url && !isHttpUrl(url)) return null;
  return {
    id: url || `custom:${index}:${name}`,
    name,
    source,
    origin: 'custom',
    preset: preset || undefined,
    presetUrl: url || undefined,
  };
}

/**
 * A custom source is an AutoEq INDEX.md, a JSON list of presets, or one
 * EqualizerAPO document. JSON objects may use `headphones`, `entries` or
 * `presets` for the list.
 */
export function parseCustomEqDocument(
  text: string,
  sourceUrl: string,
): { entries: CatalogEntry[]; error?: 'unrecognized' | 'invalid-json' } {
  const trimmed = text.trim();
  if (!trimmed) return { entries: [], error: 'unrecognized' };
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let data: unknown;
    try {
      data = JSON.parse(trimmed);
    } catch {
      return { entries: [], error: 'invalid-json' };
    }
    const list = Array.isArray(data)
      ? data
      : data && typeof data === 'object'
        ? ((data as Record<string, unknown>).headphones ??
          (data as Record<string, unknown>).entries ??
          (data as Record<string, unknown>).presets)
        : null;
    if (!Array.isArray(list)) return { entries: [], error: 'unrecognized' };
    const entries = list
      .map((item, index) => entryFromJson(item, index))
      .filter((item): item is CatalogEntry => !!item);
    return entries.length > 0 ? { entries } : { entries: [], error: 'unrecognized' };
  }
  if (/^- \[[^\]]+\]\(/m.test(trimmed)) {
    const indexUrl = /index\.md(?:$|\?)/i.test(sourceUrl)
      ? sourceUrl
      : `${sourceUrl.replace(/\/$/, '')}/INDEX.md`;
    const entries = parseAutoEqIndex(trimmed, indexUrl).map((entry) => ({
      ...entry,
      origin: 'custom' as const,
    }));
    return entries.length > 0 ? { entries } : { entries: [], error: 'unrecognized' };
  }
  if (/preamp:|filter\s+\d+\s*:/i.test(trimmed)) {
    const file = safeDecode(sourceUrl.split('?')[0]?.split('/').pop() || 'Custom preset');
    return {
      entries: [
        {
          id: sourceUrl || 'custom:preset',
          name: file.replace(/\.txt$/i, '') || 'Custom preset',
          source: 'Custom',
          origin: 'custom',
          preset: trimmed,
        },
      ],
    };
  }
  return { entries: [], error: 'unrecognized' };
}

export function mergeCatalogEntries(groups: CatalogEntry[][]): CatalogEntry[] {
  const seen = new Set<string>();
  const out: CatalogEntry[] = [];
  for (const group of groups) {
    for (const entry of group) {
      const key = entry.id.replace(/^\.\//, '');
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(entry);
    }
  }
  return out;
}

function fold(value: string): string {
  return value
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[:_\-/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function swapRomans(value: string): string {
  return value.replace(/\biii\b/g, '3').replace(/\bii\b/g, '2').replace(/\biv\b/g, '4');
}

export function searchCatalog(entries: CatalogEntry[], query: string, limit = 100): CatalogEntry[] {
  const q = fold(query);
  if (!q) return entries.filter((entry) => entry.origin !== 'index').slice(0, 200);
  const alt = swapRomans(q);
  const hits: CatalogEntry[] = [];
  for (const entry of entries) {
    const hay = fold(`${entry.name} ${entry.source}`);
    const swapped = swapRomans(hay);
    if (hay.includes(q) || (alt !== q && hay.includes(alt)) || swapped.includes(q)) {
      hits.push(entry);
      if (hits.length >= limit) break;
    }
  }
  return hits;
}

interface CachedDoc {
  at: number;
  text: string;
}

interface CacheMeta {
  officialAt?: number;
  customUrl?: string;
  customAt?: number;
}

async function files() {
  return import('expo-file-system/legacy');
}

async function cacheDir(): Promise<string | null> {
  const FileSystem = await files();
  const root = FileSystem.cacheDirectory ?? FileSystem.documentDirectory;
  if (!root) return null;
  const dir = `${root}autoeq/`;
  try {
    await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
  } catch {
    // Already there.
  }
  return dir;
}

async function readJson<T>(path: string): Promise<T | null> {
  const FileSystem = await files();
  try {
    const raw = await FileSystem.readAsStringAsync(path);
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function writeJson(path: string, value: unknown): Promise<void> {
  const FileSystem = await files();
  await FileSystem.writeAsStringAsync(path, JSON.stringify(value));
}

function hashKey(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

async function fetchText(url: string, maxChars: number): Promise<string> {
  if (!isHttpUrl(url)) throw new Error('bad-url');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(String(response.status));
    const text = await response.text();
    if (text.length > maxChars) throw new Error('too-large');
    return text;
  } finally {
    clearTimeout(timer);
  }
}

async function readOfficial(dir: string): Promise<CachedDoc | null> {
  const FileSystem = await files();
  const meta = await readJson<CacheMeta>(`${dir}meta.json`);
  if (!meta?.officialAt) return null;
  try {
    const text = await FileSystem.readAsStringAsync(`${dir}official.md`);
    return text ? { at: meta.officialAt, text } : null;
  } catch {
    return null;
  }
}

async function writeOfficial(dir: string, text: string): Promise<void> {
  const FileSystem = await files();
  const meta = (await readJson<CacheMeta>(`${dir}meta.json`)) ?? {};
  await FileSystem.writeAsStringAsync(`${dir}official.md`, text);
  await writeJson(`${dir}meta.json`, { ...meta, officialAt: Date.now() });
}

export async function readCustomSourceUrl(): Promise<string> {
  const dir = await cacheDir();
  if (!dir) return '';
  const meta = await readJson<CacheMeta>(`${dir}meta.json`);
  return meta?.customUrl ?? '';
}

export async function writeCustomSourceUrl(url: string): Promise<void> {
  const dir = await cacheDir();
  if (!dir) return;
  const meta = (await readJson<CacheMeta>(`${dir}meta.json`)) ?? {};
  const next = url.trim();
  await writeJson(`${dir}meta.json`, {
    ...meta,
    customUrl: next,
    customAt: next ? 0 : meta.customAt,
  });
}

async function loadCustom(dir: string, url: string, force: boolean): Promise<CatalogEntry[]> {
  if (!url || !isHttpUrl(url)) return [];
  const FileSystem = await files();
  const meta = (await readJson<CacheMeta>(`${dir}meta.json`)) ?? {};
  const fresh = !force && !!meta.customAt && Date.now() - meta.customAt < AUTOEQ_CACHE_MS;
  let text = '';
  if (fresh) {
    try {
      text = await FileSystem.readAsStringAsync(`${dir}custom.txt`);
    } catch {
      text = '';
    }
  }
  if (!text) {
    const candidates = /index\.md(?:$|\?)/i.test(url) ? [url] : [url, `${url.replace(/\/$/, '')}/INDEX.md`];
    let lastError: unknown;
    for (const candidate of candidates) {
      try {
        text = await fetchText(candidate, INDEX_MAX_CHARS);
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (!text) throw lastError ?? new Error('custom');
    await FileSystem.writeAsStringAsync(`${dir}custom.txt`, text);
    await writeJson(`${dir}meta.json`, { ...meta, customUrl: url, customAt: Date.now() });
  }
  const parsed = parseCustomEqDocument(text, url);
  if (parsed.error) throw new Error(parsed.error);
  return parsed.entries;
}

/**
 * Bundled presets plus the cached or freshly downloaded AutoEq index and the
 * optional custom source. A failed download keeps the last index, then the
 * offline pack, so the picker still opens on a plane.
 */
export async function loadAutoEqCatalog(options?: { force?: boolean }): Promise<CatalogSnapshot> {
  const bundled = bundledCatalogEntries();
  const force = !!options?.force;
  let remote: CatalogEntry[] = [];
  let custom: CatalogEntry[] = [];
  let fromCache = false;
  let stale = false;
  let error: string | undefined;
  const dir = await cacheDir();
  if (dir) {
    const cached = await readOfficial(dir);
    const cachedFresh = !!cached && Date.now() - cached.at < AUTOEQ_CACHE_MS;
    if (cached && cachedFresh && !force) {
      remote = parseAutoEqIndex(cached.text, DEFAULT_AUTOEQ_INDEX_URL);
      fromCache = true;
    } else {
      try {
        const text = await fetchText(DEFAULT_AUTOEQ_INDEX_URL, INDEX_MAX_CHARS);
        await writeOfficial(dir, text);
        remote = parseAutoEqIndex(text, DEFAULT_AUTOEQ_INDEX_URL);
      } catch {
        if (cached) {
          remote = parseAutoEqIndex(cached.text, DEFAULT_AUTOEQ_INDEX_URL);
          fromCache = true;
          stale = true;
        } else {
          error = 'offline';
        }
      }
    }
    const customUrl = await readCustomSourceUrl();
    if (customUrl) {
      try {
        custom = await loadCustom(dir, customUrl, force || stale);
      } catch (err) {
        error = err instanceof Error ? err.message : 'custom';
      }
    }
  } else {
    error = 'offline';
  }
  const entries = mergeCatalogEntries([bundled, custom, remote]);
  return {
    entries,
    bundledCount: bundled.length,
    remoteCount: remote.length,
    customCount: custom.length,
    fromCache,
    stale,
    error,
  };
}

async function readPresetCache(url: string): Promise<CachedDoc | null> {
  const dir = await cacheDir();
  if (!dir) return null;
  const FileSystem = await files();
  try {
    const raw = await FileSystem.readAsStringAsync(`${dir}preset-${hashKey(url)}.txt`);
    const split = raw.indexOf('\n');
    if (split < 0) return null;
    const at = Number.parseInt(raw.slice(0, split), 10);
    if (!Number.isFinite(at)) return null;
    return { at, text: raw.slice(split + 1) };
  } catch {
    return null;
  }
}

async function writePresetCache(url: string, text: string): Promise<void> {
  const dir = await cacheDir();
  if (!dir) return;
  const FileSystem = await files();
  await FileSystem.writeAsStringAsync(`${dir}preset-${hashKey(url)}.txt`, `${Date.now()}\n${text}`);
}

/** Bundled text, or the downloaded ParametricEQ file for an index row. */
export async function fetchPresetText(entry: CatalogEntry): Promise<string> {
  if (entry.preset?.trim()) return entry.preset;
  if (!entry.presetUrl) throw new Error('no-preset');
  const urls = parametricEqUrls(entry.presetUrl);
  for (const url of urls) {
    const cached = await readPresetCache(url);
    if (cached && Date.now() - cached.at < AUTOEQ_CACHE_MS && /preamp:|filter\s+\d+\s*:/i.test(cached.text)) {
      return cached.text;
    }
  }
  let stale = '';
  for (const url of urls) {
    const cached = await readPresetCache(url);
    try {
      const text = await fetchText(url, PRESET_MAX_CHARS);
      if (!/preamp:|filter\s+\d+\s*:/i.test(text)) continue;
      await writePresetCache(url, text);
      return text;
    } catch {
      if (cached && /preamp:|filter\s+\d+\s*:/i.test(cached.text)) stale = cached.text;
    }
  }
  if (stale) return stale;
  throw new Error('download');
}
