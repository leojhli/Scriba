// Words on screen and when they're heard: splits a line into tappable words (any language,
// including Chinese and Japanese, which have no spaces) and works out when each word plays,
// so the overlay can highlight it and "tap a word" can play just that word.
import type { Segment } from "./shared/types";

export type Token = { text: string; word: boolean };
export type Span = { start: number; end: number };

/** Splits text into words and the bits between them (spaces, punctuation), keeping every character. */
export function splitWords(text: string, locale?: string): Token[] {
  const seg = new Intl.Segmenter(locale, { granularity: "word" });
  return [...seg.segment(text)].map((s) => ({ text: s.segment, word: !!s.isWordLike }));
}

const LETTER = /[\p{L}\p{N}]/u;
const SENTENCE = /[.?!…。！？]/u;
const CLAUSE = /[,;:，、；：—–]/u;

/** How long a character takes to say, relative to a letter: pauses at punctuation, a little at spaces. */
function weight(ch: string): number {
  if (LETTER.test(ch)) return 1;
  if (SENTENCE.test(ch)) return 4;
  if (CLAUSE.test(ch)) return 2.5;
  if (/\s/u.test(ch)) return 0.5;
  return 0;
}

/** When each character of `text` is heard, spread over [start, end] by how long it takes to say. */
export function spreadTimes(text: string, start: number, end: number): Span[] {
  const chars = [...text];
  const total = chars.reduce((n, c) => n + weight(c), 0) || 1;
  const per = Math.max(0, end - start) / total;
  let at = start;
  return chars.map((c) => {
    const s = at;
    at += weight(c) * per;
    return { start: s, end: at };
  });
}

/**
 * When each character of the segment's text is heard. With Scribe's word timings (videos
 * transcribed after word timings were kept), letters are placed inside their own word; otherwise
 * they're spread over the whole line.
 */
export function charTimes(seg: Pick<Segment, "start" | "end" | "text" | "words">): Span[] {
  const chars = [...seg.text];
  const fallback = () => spreadTimes(seg.text, seg.start, seg.end);
  if (!seg.words?.length) return fallback();
  // Letters in order, each with its time inside its word.
  const letters: Span[] = [];
  for (const w of seg.words) {
    const n = [...w.text].filter((c) => LETTER.test(c)).length;
    for (let k = 0; k < n; k++)
      letters.push({ start: w.start + ((w.end - w.start) * k) / n, end: w.start + ((w.end - w.start) * (k + 1)) / n });
  }
  if (letters.length !== chars.filter((c) => LETTER.test(c)).length) return fallback(); // text was edited
  // Non-letters (spaces, punctuation) sit between their neighbours.
  let li = 0;
  let prevEnd = seg.start;
  return chars.map((c) => {
    if (!LETTER.test(c)) return { start: prevEnd, end: letters[li]?.start ?? seg.end };
    const t = letters[li++];
    prevEnd = t.end;
    return t;
  });
}

/** Each token's span from character times; null for tokens that aren't words. */
export function tokenSpans(tokens: Token[], times: Span[]): (Span | null)[] {
  let at = 0;
  return tokens.map((tok) => {
    const n = [...tok.text].length;
    const from = at;
    at += n;
    if (!tok.word || !n || !times.length) return null;
    const first = times[Math.min(from, times.length - 1)];
    const last = times[Math.min(from + n - 1, times.length - 1)];
    return { start: first.start, end: last.end };
  });
}

/** The word being heard at time t: the last word that has started (so pauses keep it lit), or -1. */
export function tokenAt(spans: (Span | null)[], t: number): number {
  let hit = -1;
  for (let i = 0; i < spans.length; i++) {
    const s = spans[i];
    if (!s) continue;
    if (s.start > t) break;
    hit = i;
  }
  return hit;
}

const fold = (c: string) => c.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase();

/**
 * When each character of Scriba's note is heard, from the voice's word timings. The note on
 * screen can differ a little from what was said (romanization in brackets is shown but not
 * spoken), so letters are matched in order and anything unmatched takes the time of the letter
 * before it. Null when too little matches to trust (then pace by length instead).
 */
export function voiceCharTimes(text: string, words: { text: string; start: number; end: number }[]): Span[] | null {
  const heard: (Span & { c: string })[] = [];
  for (const w of words) {
    const letters = [...w.text].filter((c) => LETTER.test(c));
    letters.forEach((c, k) =>
      heard.push({ c: fold(c), start: w.start + ((w.end - w.start) * k) / letters.length, end: w.start + ((w.end - w.start) * (k + 1)) / letters.length }),
    );
  }
  if (!heard.length) return null;
  const chars = [...text];
  let hi = 0;
  let matched = 0;
  let letters = 0;
  let prev: Span = { start: heard[0].start, end: heard[0].start };
  const out = chars.map((c) => {
    if (!LETTER.test(c)) return { start: prev.end, end: heard[hi]?.start ?? prev.end };
    letters++;
    if (hi < heard.length && heard[hi].c === fold(c)) {
      matched++;
      prev = heard[hi++];
      return { start: prev.start, end: prev.end };
    }
    return { start: prev.end, end: prev.end }; // shown but not said
  });
  // Nearly every spoken letter must be found on screen; the screen may show more (romanization).
  return matched >= 0.9 * heard.length && matched >= 0.5 * letters ? out : null;
}
