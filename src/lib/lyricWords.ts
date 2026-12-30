/**
 * Lyric lines cut into words, for the karaoke that lights them as they are
 * sung (#165). Every source hands over the same thing in its own shape: an
 * OpenSubsonic server a byte offset per word, Jellyfin a character index,
 * TTML and enhanced LRC a timestamp in the middle of the text. What they all
 * come down to is where in the line each word starts, and when.
 */
import type { LyricBacking, LyricLine, LyricVoice, LyricWord, SongLyrics } from '@/api/subsonic';

const BG_WRAP_OPEN_RE = /^\s*\[bg:\s*/i;
const BG_WRAP_CLOSE_RE = /\s*\]\s*$/;
const BG_PREFIX_RE = /^\s*bg:\s*/i;
const V1_PREFIX_RE = /^\s*v1:\s*/i;
const V2_PREFIX_RE = /^\s*v(?:[2-9]|\d{2,}):\s*/i;

/**
 * Strips leading duet/backing voice prefixes (`v1:`, `v2:`/`v3:`..., `bg:`,
 * `[bg: ...]`) from a lyric line while preserving exact word-by-word timestamps.
 */
export function stripVoicePrefix(
  raw: string,
  words?: LyricWord[],
): { value: string; words?: LyricWord[]; voice?: LyricVoice; isBacking?: boolean } {
  let text = raw;
  let voice: LyricVoice | undefined;
  let isBacking = false;
  let stripLead = 0;
  let stripTrail = 0;

  for (;;) {
    let matched = false;
    const bgWrap = text.match(BG_WRAP_OPEN_RE);
    if (bgWrap && BG_WRAP_CLOSE_RE.test(text.slice(bgWrap[0].length))) {
      const closeMatch = text.match(BG_WRAP_CLOSE_RE);
      const closeLen = closeMatch ? closeMatch[0].length : 0;
      const openLen = bgWrap[0].length;
      text = text.slice(openLen, text.length - closeLen);
      stripLead += openLen;
      stripTrail += closeLen;
      isBacking = true;
      matched = true;
      continue;
    }
    const bg = text.match(BG_PREFIX_RE);
    if (bg) {
      text = text.slice(bg[0].length);
      stripLead += bg[0].length;
      isBacking = true;
      matched = true;
      continue;
    }
    const v1 = text.match(V1_PREFIX_RE);
    if (v1) {
      text = text.slice(v1[0].length);
      stripLead += v1[0].length;
      voice ??= 'v1';
      matched = true;
      continue;
    }
    const v2 = text.match(V2_PREFIX_RE);
    if (v2) {
      text = text.slice(v2[0].length);
      stripLead += v2[0].length;
      voice ??= 'v2';
      matched = true;
      continue;
    }
    if (!matched) break;
  }

  if (!voice && !isBacking) {
    return words ? { value: raw, words } : { value: raw };
  }

  const trimmedLeadExtra = text.length - text.trimStart().length;
  const trimmedTrailExtra = text.length - text.trimEnd().length;
  const value = text.trim();
  const totalLead = stripLead + trimmedLeadExtra;
  const totalTrail = stripTrail + trimmedTrailExtra;

  let nextWords = words;
  if (words && words.length > 0 && (totalLead > 0 || totalTrail > 0)) {
    let remLead = totalLead;
    const sliced: LyricWord[] = [];
    for (const w of words) {
      if (remLead >= w.value.length) {
        remLead -= w.value.length;
        continue;
      }
      const nextVal = remLead > 0 ? w.value.slice(remLead) : w.value;
      remLead = 0;
      sliced.push(nextVal === w.value ? w : { ...w, value: nextVal });
    }
    let remTrail = totalTrail;
    while (remTrail > 0 && sliced.length > 0) {
      const last = sliced[sliced.length - 1];
      if (remTrail >= last.value.length) {
        remTrail -= last.value.length;
        sliced.pop();
      } else {
        sliced[sliced.length - 1] = {
          ...last,
          value: last.value.slice(0, last.value.length - remTrail),
        };
        remTrail = 0;
      }
    }
    if (sliced.length > 0) {
      const firstTrimmed = sliced[0].value.trimStart();
      if (firstTrimmed !== sliced[0].value) {
        sliced[0] = { ...sliced[0], value: firstTrimmed };
      }
      const lastIdx = sliced.length - 1;
      const lastTrimmed = sliced[lastIdx].value.trimEnd();
      if (lastTrimmed !== sliced[lastIdx].value) {
        sliced[lastIdx] = { ...sliced[lastIdx], value: lastTrimmed };
      }
      const filtered = sliced.filter((w) => w.value.length > 0);
      nextWords = filtered.length > 0 ? filtered : undefined;
    } else {
      nextWords = undefined;
    }
  }

  return {
    value,
    ...(nextWords ? { words: nextWords } : {}),
    ...(voice ? { voice } : {}),
    ...(isBacking ? { isBacking: true } : {}),
  };
}

/** Normalizes voice/backing prefixes on a single `LyricLine` (and its `translation`). */
export function normalizeLyricLine(line: LyricLine): LyricLine {
  const stripped = stripVoicePrefix(line.value, line.words);
  const voice = line.voice ?? stripped.voice;
  const isBacking = line.isBacking || stripped.isBacking;
  const nextTranslation = line.translation
    ? stripVoicePrefix(line.translation).value
    : undefined;
  const changed =
    stripped.value !== line.value ||
    stripped.words !== line.words ||
    voice !== line.voice ||
    !!isBacking !== !!line.isBacking ||
    nextTranslation !== line.translation;
  if (!changed) return line;
  return {
    ...line,
    value: stripped.value,
    ...(stripped.words ? { words: stripped.words } : { words: undefined }),
    ...(voice ? { voice } : {}),
    ...(isBacking ? { isBacking: true } : {}),
    ...(nextTranslation !== undefined ? { translation: nextTranslation } : {}),
  };
}

/** Strips voice/backing prefixes across every line of a `SongLyrics` object. */
export function normalizeLyricVoices(lyrics: SongLyrics): SongLyrics {
  return {
    ...lyrics,
    lines: lyrics.lines.map(normalizeLyricLine),
  };
}

/** True only when the song contains both `v1` and `v2` voices (Apple Music-style duet). */
export function hasDuetVoices(lines: readonly LyricLine[]): boolean {
  let seenV1 = false;
  let seenV2 = false;
  for (const line of lines) {
    if (line.voice === 'v1') seenV1 = true;
    else if (line.voice === 'v2') seenV2 = true;
    if (seenV1 && seenV2) return true;
  }
  return false;
}

/** Where a word starts in its line (a string index) and when it is sung. */
export interface WordMark {
  at: number;
  start: number;
  end?: number;
}

/**
 * Cuts `text` at the marks. What lies between two words goes with the first
 * (a space, usually), and anything before the first word goes with it too, so
 * the words put back together are the line exactly as it reads.
 *
 * Marks out of order or outside the line are times that cannot be trusted:
 * none come back, and the line lights up whole as it always has.
 */
export function wordsAt(text: string, marks: WordMark[]): LyricWord[] | undefined {
  if (marks.length === 0) return undefined;
  for (let i = 0; i < marks.length; i++) {
    const { at } = marks[i];
    if (at < 0 || at >= text.length || (i > 0 && at <= marks[i - 1].at)) return undefined;
  }
  return marks.map((m, i) => ({
    start: m.start,
    ...(m.end !== undefined ? { end: m.end } : {}),
    value: text.slice(i === 0 ? 0 : m.at, i + 1 < marks.length ? marks[i + 1].at : undefined),
  }));
}

/**
 * The same for marks taken before the line was trimmed, which is how the
 * timestamps inside a text come out: read with the marks in it, trimmed after.
 * A mark with nothing after it is not a word but where the last one ends, and
 * two in the same place are one word, the later.
 */
export function trimmedWords(
  raw: string,
  marks: WordMark[],
): { value: string; words?: LyricWord[] } {
  const value = raw.trim();
  const lead = raw.length - raw.trimStart().length;
  const kept: WordMark[] = [];
  let end: number | undefined;
  for (const m of marks) {
    const at = Math.max(0, m.at - lead);
    if (at >= value.length) end = m.start;
    else if (kept.length > 0 && kept[kept.length - 1].at === at) kept[kept.length - 1] = { ...m, at };
    else kept.push({ ...m, at });
  }
  const words = wordsAt(value, kept);
  if (!words) return { value };
  const last = words[words.length - 1];
  if (end !== undefined && last.end === undefined) words[words.length - 1] = { ...last, end };
  return { value, words };
}

/**
 * When each word of a line is sung out, which is what the karaoke fills on.
 *
 * The source's own end when it sent one (TTML and Jellyfin do); the next
 * word's start when it did not, since words follow one another; for the last
 * word, the next line's start - how long the phrase is held - capped, because
 * that gap is often silence rather than a note, and a word that takes four
 * seconds to fill reads as one that never does. Nothing after the word at all:
 * a guess, which is all it can be.
 *
 * `handover` is when the line stops being the one on screen, in the same
 * clock these times are read in. Nothing fills past it: a word still filling
 * when its row stops being the active one would jump to full colour (and its
 * shine disappear) in front of whoever is watching. Nor past the next word,
 * whatever the source said - fills follow one another, they do not overlap.
 */
export function wordEnds(words: LyricWord[], handover?: number): number[] {
  const gone = handover ?? Infinity;
  return words.map((w, i) => {
    const next = words[i + 1]?.start;
    const until =
      next !== undefined
        ? Math.min(w.end ?? next, next)
        : (w.end ?? Math.min(gone, w.start + HELD_LIMIT_MS));
    return Math.max(Math.min(until, gone), w.start);
  });
}

/** The most the last word fills for when nothing says when it ends. */
const HELD_LIMIT_MS = 2500;

/**
 * The string index a UTF-8 byte offset lands on, which is what an
 * OpenSubsonic cue gives, or -1 when it falls inside a character.
 */
export function indexOfByte(text: string, byte: number): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    if (bytes === byte) return i;
    if (bytes > byte) return -1;
    const code = text.codePointAt(i)!;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (code > 0xffff) i++;
  }
  return -1;
}

/**
 * An OpenSubsonic cue line cut into its words (`songLyrics` version 2).
 *
 * By `byteStart`, which is what the spec fixes. A server that got the bytes
 * wrong still sent each word's text, so failing that they are looked for in
 * the line in order.
 */
export function wordsFromCues(
  text: string,
  cues: { start: number; end?: number; value?: string; byteStart?: number }[],
  offset = 0,
): LyricWord[] | undefined {
  const time = (c: { start: number; end?: number }) => ({
    start: Math.max(0, c.start - offset),
    ...(c.end !== undefined ? { end: Math.max(0, c.end - offset) } : {}),
  });
  const byBytes = wordsAt(
    text,
    cues.map((c) => ({
      at: c.byteStart === undefined ? -1 : indexOfByte(text, c.byteStart),
      ...time(c),
    })),
  );
  if (byBytes) return byBytes;
  let from = 0;
  return wordsAt(
    text,
    cues.map((c) => {
      const at = c.value ? text.indexOf(c.value, from) : -1;
      if (at >= 0) from = at + c.value!.length;
      return { at, ...time(c) };
    }),
  );
}

/** One voice of a server `structuredLyrics` entry (OpenSubsonic `songLyrics`). */
export interface ServerCue {
  start: number;
  end?: number;
  value?: string;
  byteStart?: number;
}

/** A timed line of a server `structuredLyrics` entry. */
export interface ServerCueLine {
  /** The `line` it times; backing voices share their lead line's index. */
  index?: number;
  value?: string;
  cue?: ServerCue[];
}

/** A server `structuredLyrics` entry, as `getLyricsBySongId` answers it. */
export interface ServerStructuredLyrics {
  kind?: string;
  synced?: boolean;
  /** Global offset in ms; positive = lyrics should appear earlier. */
  offset?: number;
  line?: { start?: number; value?: string }[];
  cueLine?: ServerCueLine[];
}

/**
 * A backing vocal from a server cue line that shares its lead line's index.
 *
 * The spec puts the main voice first and the backing ones after it. Without
 * word timings the segment still shows, timed at line level from its cues.
 */
function backingFromCue(cl: ServerCueLine, offset: number): LyricBacking | null {
  const value = cl.value;
  if (!value || !cl.cue?.length) return null;
  const words = wordsFromCues(value, cl.cue, offset);
  if (words?.length) {
    const last = words[words.length - 1];
    return {
      start: words[0].start,
      ...(last.end !== undefined ? { end: last.end } : {}),
      value,
      words,
    };
  }
  let start = Infinity;
  let end = -Infinity;
  for (const c of cl.cue) {
    if (Number.isFinite(c.start)) start = Math.min(start, c.start);
    if (c.end !== undefined && Number.isFinite(c.end)) end = Math.max(end, c.end);
  }
  if (!Number.isFinite(start)) return null;
  return {
    start: Math.max(0, start - offset),
    ...(end > start ? { end: Math.max(0, end - offset) } : {}),
    value,
  };
}

/**
 * A server `structuredLyrics` entry cut into singable lines, backing vocals
 * included. Pure (no network) so the mapping is testable: `getLyricsBySongId`
 * only picks the entry and hands it over.
 */
export function structuredSongLyrics(pick: ServerStructuredLyrics): SongLyrics | null {
  if (!pick.line?.length) return null;
  const synced = !!pick.synced;
  const offset = pick.offset ?? 0;
  // Every cue line of each index, in order: the first is the lead voice, the
  // rest are the backing ones sharing its line.
  const cues = new Map<number, ServerCueLine[]>();
  if (synced) {
    pick.cueLine?.forEach((cl, i) => {
      const at = cl.index ?? i;
      const list = cues.get(at);
      if (list) list.push(cl);
      else cues.set(at, [cl]);
    });
  }
  const lines = pick.line.map((ln, i): LyricLine => {
    const all = cues.get(i) ?? [];
    const text = all[0]?.value;
    const cue = all[0]?.cue;
    const words = text && cue?.length ? wordsFromCues(text, cue, offset) : undefined;
    const backing: LyricBacking[] = [];
    for (const extra of all.slice(1)) {
      const seg = backingFromCue(extra, offset);
      if (seg) backing.push(seg);
    }
    return normalizeLyricLine({
      // The cue line's own text when it has words, since they are cut out of
      // it, and `line` may carry the backing vocals alongside.
      value: words && text ? text : (ln.value ?? ''),
      ...(synced && ln.start !== undefined
        ? { start: Math.max(0, ln.start - offset) }
        : {}),
      ...(words ? { words } : {}),
      ...(backing.length > 0 ? { backing } : {}),
    });
  });
  return { synced, lines: synced ? inTimeOrder(lines) : lines };
}

/**
 * Synced lines in the order they are sung. The server hands them over in the
 * order it stored them, which for some files is not that: a chorus written
 * once with several timestamps, or sections moved around. The player looks
 * for the line being sung by walking forward until a line starts later, so
 * one late line near the top kept the first line lit for the whole song, while
 * tapping a line still jumped to the right place. Stable, and a line with no
 * time stays after the one before it.
 */
function inTimeOrder(lines: LyricLine[]): LyricLine[] {
  let last = 0;
  const keyed = lines.map((line, i) => {
    if (line.start !== undefined) last = line.start;
    return { line, at: line.start ?? last, i };
  });
  keyed.sort((a, b) => a.at - b.at || a.i - b.i);
  return keyed.map((k) => k.line);
}

/** Scripts written without spaces, where a line may break between any two timed words. */
const UNSPACED_RE = /[\u0E00-\u0EFF\u1000-\u109F\u1780-\u17FF\u3000-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uFF00-\uFFEF]/;

/**
 * Word indices grouped into what a line may not break inside: syllables of
 * one word come as separate timed words with no space between them (#312).
 */
export function wordGroups(words: LyricWord[]): number[][] {
  const groups: number[][] = [];
  words.forEach((word, i) => {
    const prev = words[i - 1]?.value;
    const joined =
      prev != null &&
      !/\s$/.test(prev) &&
      !/^\s/.test(word.value) &&
      !UNSPACED_RE.test(prev.slice(-1)) &&
      !UNSPACED_RE.test(word.value.charAt(0));
    if (joined) groups[groups.length - 1].push(i);
    else groups.push([i]);
  });
  return groups;
}
