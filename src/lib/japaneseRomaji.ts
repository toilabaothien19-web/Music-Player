/**
 * Lightweight, offline, zero-dependency Japanese Kana → Hepburn Romaji converter.
 *
 * Used for displaying romanized pronunciation underneath Japanese lyrics lines
 * when the server did not already provide a translation/pronunciation line.
 */

const KANA_RE = /[\u3040-\u309F\u30A0-\u30FF]/;

/** True when `text` contains at least one Hiragana or Katakana character. */
export function hasJapaneseKana(text: string): boolean {
  return KANA_RE.test(text);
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
