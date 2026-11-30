import fs from "node:fs/promises";
import { ElevenLabsClient } from "@elevenlabs/elevenlabs-js";
import { groupWords, type Word } from "../shared/segments";
import type { SpeechPart } from "../shared/text";
import type { Segment } from "../shared/types";
import { joinMp3, mp3Duration } from "./mp3";

const SCRIBE_MODEL = process.env.ELEVENLABS_SCRIBE_MODEL ?? "scribe_v2";
const TTS_MODEL = process.env.ELEVENLABS_TTS_MODEL ?? "eleven_flash_v2_5";
// Scriba's voice: "Hope - upbeat and clear" from the ElevenLabs voice library
// (published by its voice actor). Never a clone of an actor from the video.
const VOICE_ID = process.env.ELEVENLABS_VOICE_ID ?? "tnSpp4vdxKPjI9w0GnoV";

// A tapped word is said by a native speaker of its language. Hope is an English voice: even with
// the language code set, a short Chinese word on its own came out anglicised ("Musa" for 暮色,
// "Suan mei" for 酸梅); a native voice said all of them in Mandarin (12/12 vs 5/12, checked with
// Scribe on 2026-11-29). Languages not listed here use Scriba's voice.
const WORD_VOICES: Record<string, string> = {
  zh: "ByhETIclHirOlWnWKhHc", // "Shan Shan - Young Energetic Female", Beijing Mandarin, ElevenLabs voice library
};

// A single word on its own gives TTS nothing to go on, so it guesses the tone: 入 (rù) came out
// as rú or lù every time. Said at the end of a short sentence ("this word is read …"), it gets
// the tone right (入 2/2 vs 0/2, checked with Scribe on 2026-11-29); only the word is kept.
const WORD_CARRIERS: Record<string, string> = {
  zh: "这个词念",
};

/** The voice that says a tapped word in this language. */
export function wordVoice(languageCode: string | null): string {
  return (languageCode && WORD_VOICES[languageCode]) || VOICE_ID;
}

let client: ElevenLabsClient | null = null;
function eleven(): ElevenLabsClient {
  if (!process.env.ELEVENLABS_API_KEY) throw new Error("ELEVENLABS_API_KEY is not set in .env.server");
  return (client ??= new ElevenLabsClient({ apiKey: process.env.ELEVENLABS_API_KEY }));
}

export type { Word };

/** Scribe with word timestamps. `lang` omitted = auto-detect. Returns only spoken words. */
export async function transcribeWords(
  path: string,
  lang?: string | null,
): Promise<{ text: string; language: string | null; words: Word[] }> {
  const res = await eleven().speechToText.convert({
    file: { path },
    modelId: SCRIBE_MODEL,
    ...(lang ? { languageCode: lang } : {}),
    timestampsGranularity: "word",
    tagAudioEvents: false,
  });
  if (!("words" in res)) throw new Error("unexpected Scribe response (multichannel/webhook)");
  const words = res.words
    .filter((w) => w.type === "word" && w.start != null && w.end != null)
    // logprob: how sure Scribe was of each word (≤ 0). Shadowing turns it into a clarity score.
    .map((w) => ({ text: w.text, start: w.start!, end: w.end!, ...(Number.isFinite(w.logprob) ? { logprob: w.logprob } : {}) }));
  return { text: res.text, language: res.languageCode || null, words };
}

/** Transcribes a whole video's audio, auto-detecting the language. */
export async function transcribe(path: string, lang?: string | null): Promise<{ segments: Segment[]; language: string | null }> {
  const { words, language } = await transcribeWords(path, lang);
  return { segments: groupWords(words), language };
}

async function streamToBuffer(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  return Buffer.from(await new Response(stream).arrayBuffer());
}

/** Voice Isolator: writes the dialogue-only track to outPath. Returns outPath, or null on error. */
export async function isolate(inPath: string, outPath: string): Promise<string | null> {
  try {
    const stream = await eleven().audioIsolation.convert({ audio: { path: inPath } });
    await fs.writeFile(outPath, await streamToBuffer(stream));
    return outPath;
  } catch (e) {
    console.error("[eleven] isolate failed", e);
    return null;
  }
}

type TtsOpts = { languageCode?: string; previousText?: string; nextText?: string };
type Spoken = { audio: Buffer; words: VoiceWord[] };

/** When a word of Scriba's voice is heard, in seconds into the clip. */
export type VoiceWord = { text: string; start: number; end: number };

// A word in TTS alignment: one CJK character, or a run of other letters/digits.
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const LETTER = /[\p{L}\p{N}\p{M}]/u;

/** Groups ElevenLabs' per-character timings into words. */
export function wordsFromAlignment(chars: string[], starts: number[], ends: number[]): VoiceWord[] {
  const words: VoiceWord[] = [];
  let cur: VoiceWord | null = null;
  chars.forEach((ch, i) => {
    if (!LETTER.test(ch) || CJK_CHAR.test(ch)) {
      cur = null;
      if (CJK_CHAR.test(ch)) words.push({ text: ch, start: starts[i], end: ends[i] });
      return;
    }
    if (cur) {
      cur.text += ch;
      cur.end = ends[i];
    } else words.push((cur = { text: ch, start: starts[i], end: ends[i] }));
  });
  return words;
}

async function retry429<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (e) {
      // Several parts go out at once; on a busy plan ElevenLabs answers 429. Retry once.
      if (attempt >= 1 || (e as { statusCode?: number }).statusCode !== 429) throw e;
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}

const ttsBody = (text: string, opts: TtsOpts) => ({
  text,
  modelId: TTS_MODEL,
  outputFormat: "mp3_44100_128" as const,
  ...(opts.languageCode ? { languageCode: opts.languageCode } : {}),
  ...(opts.previousText ? { previousText: opts.previousText } : {}),
  ...(opts.nextText ? { nextText: opts.nextText } : {}),
});

async function tts(text: string, opts: TtsOpts = {}, voiceId = VOICE_ID): Promise<Buffer> {
  return retry429(async () => streamToBuffer(await eleven().textToSpeech.convert(voiceId, ttsBody(text, opts))));
}

/** TTS plus when each word is said, so the overlay can light words in time with the voice. */
async function ttsTimed(text: string, opts: TtsOpts = {}): Promise<Spoken> {
  const res = await retry429(() => eleven().textToSpeech.convertWithTimestamps(VOICE_ID, ttsBody(text, opts)));
  const a = res.alignment;
  return {
    audio: Buffer.from(res.audioBase64, "base64"),
    words: a ? wordsFromAlignment(a.characters, a.characterStartTimesSeconds, a.characterEndTimesSeconds) : [],
  };
}

/** Text-to-speech in Scriba's voice. Writes an mp3 to outPath. */
export async function speak(text: string, outPath: string): Promise<string> {
  await fs.writeFile(outPath, await tts(text));
  return outPath;
}

/**
 * A tapped word said at the end of a carrier sentence (see WORD_CARRIERS), with when the word
 * starts and ends in the audio, so the caller can keep just the word. Null for languages without
 * a carrier, or when the timings don't come back.
 */
export async function speakInCarrier(
  word: string,
  languageCode: string | null,
): Promise<{ audio: Buffer; start: number; end: number } | null> {
  const carrier = languageCode && WORD_CARRIERS[languageCode];
  if (!carrier) return null;
  const text = `${carrier}${word}。`;
  const res = await retry429(() =>
    eleven().textToSpeech.convertWithTimestamps(wordVoice(languageCode), ttsBody(text, { languageCode: languageCode ?? undefined })),
  );
  const a = res.alignment;
  const from = carrier.length; // alignment is per UTF-16 character, like String.length
  const to = from + word.length - 1;
  if (!a || a.characters.slice(from, to + 1).join("") !== word) return null;
  return { audio: Buffer.from(res.audioBase64, "base64"), start: a.characterStartTimesSeconds[from], end: a.characterEndTimesSeconds[to] };
}

/** A tapped word, said by a native speaker of the video's language (see WORD_VOICES). */
export async function speakIn(text: string, languageCode: string | null, outPath: string): Promise<string> {
  await fs.writeFile(outPath, await tts(text, languageCode ? { languageCode } : {}, wordVoice(languageCode)));
  return outPath;
}

/**
 * Speaks a summary that quotes another language: English parts with "en", quotes with the
 * video's language code, so "难追" sounds Mandarin instead of "nonjui". The parts are made in
 * parallel (English parts get the neighbouring text as context, for natural intonation) and joined.
 * Returns when each word is heard in the joined file (each part's timings shifted by the clips before it).
 */
export async function speakMixed(parts: SpeechPart[], language: string | null, outPath: string): Promise<VoiceWord[]> {
  if (!parts.length) throw new Error("nothing to say");
  const clips = await Promise.all(
    parts.map((p, i) =>
      ttsTimed(
        p.text,
        // Quotes get no context: English around a short quote pulls it back to an English accent
        // (难追 with context → "Nanjue" 3/3 times; without → Mandarin 3/3, checked with Scribe).
        p.foreign
          ? { languageCode: language ?? undefined }
          : parts.length <= 1
            ? {}
            : {
                languageCode: "en",
                previousText: parts.slice(0, i).map((q) => q.text).join(" ").slice(-300) || undefined,
                nextText: parts.slice(i + 1).map((q) => q.text).join(" ").slice(0, 300) || undefined,
              },
      ),
    ),
  );
  await fs.writeFile(outPath, joinMp3(clips.map((c) => c.audio)));
  const words: VoiceWord[] = [];
  let offset = 0;
  for (const c of clips) {
    for (const w of c.words) words.push({ text: w.text, start: w.start + offset, end: w.end + offset });
    offset += mp3Duration(c.audio);
  }
  return words;
}
