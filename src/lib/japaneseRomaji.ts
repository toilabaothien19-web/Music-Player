/**
 * Japanese Romaji romanization helper:
 * - Pure Hiragana/Katakana lines (no Kanji) convert offline via Hepburn rules.
 * - Tracks containing Kanji batch lines through Google Translate's `dt=rm`
 *   romanization endpoint (chunked <= 1500 chars, 6s AbortController timeout)
 *   and persist results via pluggable memory + disk cache (`songId + linesHash`).
 * - Strictly never emits mixed Kanji+Romaji strings when offline/failed/partial.
 */

const KANA_RE = /[\u3040-\u309F\u30A0-\u30FF]/;
const KANJI_RE = /[\u4E00-\u9FFF\u3400-\u4DBF\u3005]/;
const GOOGLE_ROMAJI_ENDPOINT =
  'https://translate.googleapis.com/translate_a/single?client=gtx&sl=ja&tl=en&dt=rm&q=';
const DEFAULT_MAX_CHUNK_CHARS = 1500;
const DEFAULT_TIMEOUT_MS = 6000;
const MEMORY_CACHE_LIMIT = 200;

/** True when `text` contains at least one Hiragana or Katakana character. */
export function hasJapaneseKana(text: string): boolean {
  return KANA_RE.test(text);
}

/** True when `text` contains at least one CJK Kanji / iteration mark (`々`). */
export function hasJapaneseKanji(text: string): boolean {
  return KANJI_RE.test(text);
}

/** True when `text` contains any Japanese Kana or Kanji character. */
export function hasJapaneseText(text: string): boolean {
  return hasJapaneseKana(text) || hasJapaneseKanji(text);
}

/** Extended Katakana digraphs normalized before Hiragana folding. */
const KATA_DIGRAPHS: Record<string, string> = {
  ヴァ: 'va',
  ヴィ: 'vi',
  ヴ: 'vu',
  ヴェ: 've',
  ヴォ: 'vo',
  ヴュ: 'vyu',
  ファ: 'fa',
  フィ: 'fi',
  フェ: 'fe',
  フォ: 'fo',
  フュ: 'fyu',
  ティ: 'ti',
  トゥ: 'tu',
  ディ: 'di',
  ドゥ: 'du',
  デュ: 'dyu',
  ウィ: 'wi',
  ウェ: 'we',
  ウォ: 'wo',
  シェ: 'she',
  ジェ: 'je',
  チェ: 'che',
  ツァ: 'tsa',
  ツィ: 'tsi',
  ツェ: 'tse',
  ツォ: 'tso',
  クァ: 'kwa',
  クィ: 'kwi',
  クェ: 'kwe',
  クォ: 'kwo',
  グァ: 'gwa',
  イェ: 'ye',
};

/** Standard Hiragana digraphs (yoon). */
const HIRA_DIGRAPHS: Record<string, string> = {
  きゃ: 'kya', きゅ: 'kyu', きょ: 'kyo',
  ぎゃ: 'gya', ぎゅ: 'gyu', ぎょ: 'gyo',
  しゃ: 'sha', しゅ: 'shu', しょ: 'sho',
  じゃ: 'ja',  じゅ: 'ju',  じょ: 'jo',
  ちゃ: 'cha', ちゅ: 'chu', ちょ: 'cho',
  ぢゃ: 'ja',  ぢゅ: 'ju',  ぢょ: 'jo',
  にゃ: 'nya', にゅ: 'nyu', にょ: 'nyo',
  ひゃ: 'hya', ひゅ: 'hyu', ひょ: 'hyo',
  びゃ: 'bya', びゅ: 'byu', びょ: 'byo',
  ぴゃ: 'pya', ぴゅ: 'pyu', ぴょ: 'pyo',
  みゃ: 'mya', みゅ: 'myu', みょ: 'myo',
  りゃ: 'rya', りゅ: 'ryu', りょ: 'ryo',
  // Rare Hiragana foreign combinations
  ふぁ: 'fa', ふぃ: 'fi', ふぇ: 'fe', ふぉ: 'fo',
  うぃ: 'wi', うぇ: 'we', うぉ: 'wo',
  てぃ: 'ti', でぃ: 'di',
  しぇ: 'she', じぇ: 'je', ちぇ: 'che',
};

/** Standard Hiragana monographs (Hepburn). */
const HIRA_MONO: Record<string, string> = {
  あ: 'a', い: 'i', う: 'u', え: 'e', お: 'o',
  か: 'ka', き: 'ki', く: 'ku', け: 'ke', こ: 'ko',
  が: 'ga', ぎ: 'gi', ぐ: 'gu', げ: 'ge', ご: 'go',
  さ: 'sa', し: 'shi', す: 'su', せ: 'se', そ: 'so',
  ざ: 'za', じ: 'ji', ず: 'zu', ぜ: 'ze', ぞ: 'zo',
  た: 'ta', ち: 'chi', つ: 'tsu', て: 'te', と: 'to',
  だ: 'da', ぢ: 'ji', づ: 'zu', で: 'de', ど: 'do',
  な: 'na', に: 'ni', ぬ: 'nu', ね: 'ne', の: 'no',
  は: 'ha', ひ: 'hi', ふ: 'fu', へ: 'he', ほ: 'ho',
  ば: 'ba', び: 'bi', ぶ: 'bu', べ: 'be', ぼ: 'bo',
  ぱ: 'pa', ぴ: 'pi', ぷ: 'pu', ぺ: 'pe', ぽ: 'po',
  ま: 'ma', み: 'mi', む: 'mu', め: 'me', も: 'mo',
  や: 'ya', ゆ: 'yu', よ: 'yo',
  ら: 'ra', り: 'ri', る: 'ru', れ: 're', ろ: 'ro',
  わ: 'wa', ゐ: 'wi', ゑ: 'we', を: 'o',
  ぁ: 'a', ぃ: 'i', ぅ: 'u', ぇ: 'e', ぉ: 'o',
  ゃ: 'ya', ゅ: 'yu', ょ: 'yo',
};

function toHiraChar(ch: string): string {
  const code = ch.charCodeAt(0);
  if (code >= 0x30a1 && code <= 0x30f6) {
    return String.fromCharCode(code - 0x60);
  }
  return ch;
}

function isVowel(ch: string): boolean {
  return ch === 'a' || ch === 'i' || ch === 'u' || ch === 'e' || ch === 'o';
}

function lastVowel(s: string): string {
  for (let i = s.length - 1; i >= 0; i--) {
    if (isVowel(s[i])) return s[i];
  }
  return '';
}

function sokuonPrefix(romaji: string): string {
  if (!romaji) return '';
  if (romaji.startsWith('ch')) return 't';
  const first = romaji[0];
  if (first >= 'a' && first <= 'z' && !isVowel(first)) return first;
  return '';
}

/**
 * Converts Hiragana/Katakana in `text` to Hepburn Romaji, keeping Kanji and
 * ASCII intact. Returns `''` when `text` contains no Japanese Kana.
 */
export function kanaToRomaji(text: string): string {
  if (!text || !hasJapaneseKana(text)) return '';

  let out = '';
  let geminate = false;
  let i = 0;

  const emitSyllable = (rom: string) => {
    if (geminate) {
      out += sokuonPrefix(rom);
      geminate = false;
    }
    out += rom;
  };

  while (i < text.length) {
    const ch = text[i];

    // Full-width / Japanese punctuation
    if (ch === '　') {
      geminate = false;
      out += ' ';
      i++;
      continue;
    }
    if (ch === '、') {
      geminate = false;
      out += ', ';
      i++;
      continue;
    }
    if (ch === '。') {
      geminate = false;
      out += '. ';
      i++;
      continue;
    }

    // Chouonpu (long vowel mark)
    if (ch === 'ー') {
      const v = lastVowel(out);
      if (v) out += v;
      i++;
      continue;
    }

    // Sokuon (small tsu)
    const h = toHiraChar(ch);
    if (h === 'っ') {
      geminate = true;
      i++;
      continue;
    }

    // Syllabic N (ん / ン)
    if (h === 'ん') {
      geminate = false;
      const next = text[i + 1];
      if (next) {
        const nextTwo = text.slice(i + 1, i + 3);
        const nh = toHiraChar(next);
        const nhTwo = nh + (text[i + 2] ? toHiraChar(text[i + 2]) : '');
        const nextRom =
          KATA_DIGRAPHS[nextTwo] ??
          HIRA_DIGRAPHS[nhTwo] ??
          HIRA_MONO[nh] ??
          (next.length > 0 ? next.toLowerCase() : '');
        const first = nextRom[0];
        if (first && (isVowel(first) || first === 'y')) {
          out += "n'";
          i++;
          continue;
        }
      }
      out += 'n';
      i++;
      continue;
    }

    // Extended Katakana digraphs (e.g. ヴァ, ファ, ティ, シェ)
    if (i + 1 < text.length) {
      const pair = text.slice(i, i + 2);
      const kata = KATA_DIGRAPHS[pair];
      if (kata) {
        emitSyllable(kata);
        i += 2;
        continue;
      }
    }
    const kataSingle = KATA_DIGRAPHS[ch];
    if (kataSingle) {
      emitSyllable(kataSingle);
      i++;
      continue;
    }

    // Hiragana / folded Katakana digraphs
    if (i + 1 < text.length) {
      const hPair = h + toHiraChar(text[i + 1]);
      const di = HIRA_DIGRAPHS[hPair];
      if (di) {
        emitSyllable(di);
        i += 2;
        continue;
      }
    }

    // Monograph
    const mono = HIRA_MONO[h];
    if (mono) {
      emitSyllable(mono);
      i++;
      continue;
    }

    // Kanji, ASCII, or other characters pass through verbatim.
    geminate = false;
    out += ch;
    i++;
  }

  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Offline conversion strictly limited to pure-Kana lines (no Kanji).
 * Never emits mixed Kanji+Romaji strings like `行ku先ga正shiikadoukamo`.
 */
export function safeOfflineRomaji(text: string): string | undefined {
  if (!text || hasJapaneseKanji(text) || !hasJapaneseKana(text)) return undefined;
  const converted = kanaToRomaji(text);
  if (!converted || hasJapaneseKanji(converted)) return undefined;
  return converted;
}

export interface RomajiLineInput {
  value: string;
  translation?: string;
}

export interface RomajiCacheStorage {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
}

const memoryCache = new Map<string, (string | undefined)[]>();
const inFlight = new Map<string, Promise<(string | undefined)[]>>();

/** Clears the in-memory Romaji cache (primarily for unit tests). */
export function clearRomajiMemoryCache(): void {
  memoryCache.clear();
  inFlight.clear();
}

function setMemoryCache(key: string, value: (string | undefined)[]): void {
  if (memoryCache.has(key)) memoryCache.delete(key);
  memoryCache.set(key, value);
  if (memoryCache.size > MEMORY_CACHE_LIMIT) {
    const oldest = memoryCache.keys().next().value;
    if (oldest !== undefined) memoryCache.delete(oldest);
  }
}

export const ROMAJI_CACHE_VERSION = 'v2';
const LINE_SEP = '\n ||| \n';
const LINE_SEP_SPLIT_RE = /\s*\|\|\|\s*/;
const MAX_CONCURRENCY = 4;
const MAX_LENGTH_RATIO = 8;
const MIN_LENGTH_GUARD = 24;

/** Deterministic FNV-1a 32-bit hex hash combining version, songId, and lyric lines. */
export function romajiCacheKey(songId: string, lines: readonly string[]): string {
  const safeId = (songId || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  const text = lines.join('\n');
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${ROMAJI_CACHE_VERSION}_${safeId}_${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

export interface RomajiChunkItem {
  index: number;
  text: string;
}

/** Groups indexed lines into chunks whose separator-joined length stays <= `maxChars`. */
export function chunkRomajiLines(
  items: readonly RomajiChunkItem[],
  maxChars = DEFAULT_MAX_CHUNK_CHARS,
): RomajiChunkItem[][] {
  const limit = Math.max(1, maxChars);
  const chunks: RomajiChunkItem[][] = [];
  let current: RomajiChunkItem[] = [];
  let currentLen = 0;

  for (const item of items) {
    const addLen =
      current.length === 0 ? item.text.length : item.text.length + LINE_SEP.length;
    if (current.length > 0 && currentLen + addLen > limit) {
      chunks.push(current);
      current = [item];
      currentLen = item.text.length;
    } else {
      current.push(item);
      currentLen += addLen;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function sanitizeRomajiOutput(
  raw: string | null | undefined,
  sourceLine?: string,
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  if (hasJapaneseKanji(cleaned) || hasJapaneseKana(cleaned)) return undefined;
  if (sourceLine !== undefined) {
    const srcLen = sourceLine.replace(/\s+/g, '').length;
    const maxLen = Math.max(MIN_LENGTH_GUARD, srcLen * MAX_LENGTH_RATIO);
    if (srcLen > 0 && cleaned.length > maxLen) return undefined;
  }
  return cleaned;
}

/**
 * Parses Google Translate `translate_a/single?...&dt=rm` JSON payloads into
 * per-line Romaji strings aligned 1-1 with `expectedCount`.
 *
 * Returns `null` when the parsed line count does not match `expectedCount`
 * (so callers can trigger a binary-split fallback rather than dumping the
 * entire song into line 0). Any empty line, leftover Kanji/Kana, or line with
 * abnormal length (> 8x source) becomes `undefined`.
 */
export function parseGoogleRomajiResponse(
  payload: unknown,
  expectedCount: number,
  sourceLines?: readonly string[],
): (string | undefined)[] | null {
  if (expectedCount <= 0) return [];
  if (!Array.isArray(payload)) return null;
  const segments = payload[0];
  if (!Array.isArray(segments) || segments.length === 0) return null;

  const rawEntries: string[] = [];
  for (const entry of segments) {
    if (Array.isArray(entry) && typeof entry[3] === 'string') {
      rawEntries.push(entry[3]);
    }
  }
  if (rawEntries.length === 0) return null;

  const joined = rawEntries.join('');
  if (expectedCount === 1) {
    return [sanitizeRomajiOutput(joined.replace(LINE_SEP_SPLIT_RE, ' '), sourceLines?.[0])];
  }

  let parts: string[];
  if (joined.includes('|||')) {
    parts = joined.split(LINE_SEP_SPLIT_RE);
  } else if (joined.includes('\n')) {
    parts = joined.split(/\r?\n/);
  } else if (rawEntries.length === expectedCount) {
    parts = rawEntries;
  } else {
    return null;
  }

  if (parts.length !== expectedCount) {
    return null;
  }

  return parts.map((part, i) => sanitizeRomajiOutput(part, sourceLines?.[i]));
}

function maskTranslations(
  cached: readonly (string | undefined)[],
  lines: readonly RomajiLineInput[],
): (string | undefined)[] {
  return lines.map((line, i) => {
    if (line.translation) return undefined;
    const candidate = cached[i];
    if (typeof candidate === 'string') {
      return sanitizeRomajiOutput(candidate, line.value);
    }
    return safeOfflineRomaji(line.value);
  });
}

/**
 * Synchronous initial Romaji array for immediate render: returns memory-cached
 * online results when available, otherwise pure-Kana offline conversions and
 * `undefined` for Kanji lines (never mixed Kanji+Romaji).
 */
export function getInitialRomajiLines(
  songId: string | undefined,
  lines: readonly RomajiLineInput[],
): (string | undefined)[] {
  if (!lines.length) return [];
  const key = romajiCacheKey(songId || 'unknown', lines.map((l) => l.value));
  const hit = memoryCache.get(key);
  if (hit && hit.length === lines.length) {
    return maskTranslations(hit, lines);
  }
  return lines.map((l) => (l.translation ? undefined : safeOfflineRomaji(l.value)));
}

function createConcurrencyLimiter(limit: number) {
  let active = 0;
  const queue: (() => void)[] = [];

  const next = () => {
    active--;
    const wake = queue.shift();
    if (wake) wake();
  };

  return async function run<T>(task: () => Promise<T>): Promise<T> {
    if (active >= limit) {
      await new Promise<void>((resolve) => {
        queue.push(resolve);
      });
    }
    active++;
    try {
      return await task();
    } finally {
      next();
    }
  };
}

type FetchChunkResult =
  | { kind: 'ok'; values: (string | undefined)[] }
  | { kind: 'mismatch' }
  | { kind: 'error' };

async function fetchRomajiChunk(
  chunk: readonly RomajiChunkItem[],
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<FetchChunkResult> {
  const sanitizedLines = chunk.map((c) => c.text.replace(/\|\|\|/g, ' '));
  const joined = sanitizedLines.join(LINE_SEP);
  const url = `${GOOGLE_ROMAJI_ENDPOINT}${encodeURIComponent(joined)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      signal: controller.signal,
    });
    if (!res.ok) return { kind: 'error' };
    const data: unknown = await res.json();
    const parsed = parseGoogleRomajiResponse(data, chunk.length, sanitizedLines);
    if (parsed === null) return { kind: 'mismatch' };
    return { kind: 'ok', values: parsed };
  } catch {
    return { kind: 'error' };
  } finally {
    clearTimeout(timer);
  }
}

async function resolveChunkWithFallback(
  chunk: readonly RomajiChunkItem[],
  fetchImpl: typeof fetch,
  timeoutMs: number,
  runLimited: <T>(task: () => Promise<T>) => Promise<T>,
): Promise<{ anySuccess: boolean; values: (string | undefined)[] }> {
  // Only guard the leaf HTTP fetch with the concurrency limiter (never the recursive wait).
  const res = await runLimited(() => fetchRomajiChunk(chunk, fetchImpl, timeoutMs));
  if (res.kind === 'ok') {
    return { anySuccess: true, values: res.values };
  }
  if (res.kind === 'error' || chunk.length <= 1) {
    return { anySuccess: false, values: Array.from({ length: chunk.length }, () => undefined) };
  }
  const mid = Math.floor(chunk.length / 2);
  const [left, right] = await Promise.all([
    resolveChunkWithFallback(chunk.slice(0, mid), fetchImpl, timeoutMs, runLimited),
    resolveChunkWithFallback(chunk.slice(mid), fetchImpl, timeoutMs, runLimited),
  ]);
  return {
    anySuccess: left.anySuccess || right.anySuccess,
    values: [...left.values, ...right.values],
  };
}

export interface ResolveLyricsRomajiParams {
  songId?: string;
  lines: readonly RomajiLineInput[];
  storage?: RomajiCacheStorage;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxChunkChars?: number;
}

/**
 * Resolves Romaji for all lines of a song:
 * - Pure-Kana lines convert synchronously offline.
 * - Kanji lines read from memory cache, then persistent disk cache, then batch
 *   fetch online using ` ||| ` delimiters with binary-split fallback (max 4
 *   concurrent requests). Never caches failed fetches, never merges lines into
 *   line 0, and never returns strings with leftover Kanji/Kana.
 */
export async function resolveLyricsRomaji(
  params: ResolveLyricsRomajiParams,
): Promise<(string | undefined)[]> {
  const {
    songId,
    lines,
    storage,
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxChunkChars = DEFAULT_MAX_CHUNK_CHARS,
  } = params;

  const base = lines.map((l) => (l.translation ? undefined : safeOfflineRomaji(l.value)));
  const needed: RomajiChunkItem[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.translation && hasJapaneseKanji(line.value)) {
      needed.push({ index: i, text: line.value.replace(/\r?\n/g, ' ').trim() });
    }
  }
  if (needed.length === 0) return base;

  const key = romajiCacheKey(songId || 'unknown', lines.map((l) => l.value));
  const memHit = memoryCache.get(key);
  if (memHit && memHit.length === lines.length) {
    return maskTranslations(memHit, lines);
  }

  const existing = inFlight.get(key);
  if (existing) {
    const awaited = await existing;
    return maskTranslations(awaited, lines);
  }

  const work = (async (): Promise<(string | undefined)[]> => {
    if (storage) {
      try {
        const raw = await storage.get(key);
        if (raw) {
          const parsed: unknown = JSON.parse(raw);
          if (Array.isArray(parsed) && parsed.length === lines.length) {
            const sanitized = parsed.map((entry, i) =>
              typeof entry === 'string'
                ? sanitizeRomajiOutput(entry, lines[i]?.value)
                : undefined,
            );
            setMemoryCache(key, sanitized);
            return sanitized;
          }
        }
      } catch {
        // Ignore corrupt disk cache entries and re-fetch cleanly.
      }
    }

    const result = base.slice();
    if (typeof fetchImpl !== 'function') return result;

    const chunks = chunkRomajiLines(needed, maxChunkChars);
    const runLimited = createConcurrencyLimiter(MAX_CONCURRENCY);
    const outcomes = await Promise.all(
      chunks.map((chunk) => resolveChunkWithFallback(chunk, fetchImpl, timeoutMs, runLimited)),
    );

    let anySuccess = false;
    for (let c = 0; c < chunks.length; c++) {
      const outcome = outcomes[c];
      if (!outcome.anySuccess) continue;
      anySuccess = true;
      const chunk = chunks[c];
      for (let i = 0; i < chunk.length; i++) {
        const rom = sanitizeRomajiOutput(outcome.values[i], lines[chunk[i].index]?.value);
        if (rom) result[chunk[i].index] = rom;
      }
    }

    if (anySuccess) {
      setMemoryCache(key, result);
      if (storage) {
        try {
          await storage.set(
            key,
            JSON.stringify(result.map((v) => v ?? null)),
          );
        } catch {
          // Disk cache write is best-effort.
        }
      }
    }

    return result;
  })();

  inFlight.set(key, work);
  try {
    const resolved = await work;
    return maskTranslations(resolved, lines);
  } finally {
    inFlight.delete(key);
  }
}
