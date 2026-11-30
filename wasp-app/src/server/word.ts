import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { HttpError } from "wasp/server";
import type { ExtWord } from "wasp/server/api";
import type { GetWordGloss } from "wasp/server/operations";
import { hasNonLatin } from "../shared/text";
import type { WordGloss } from "../shared/types";
import { checkDemoKey } from "./demoKey";
import { speakIn, speakInCarrier, wordVoice } from "./eleven";
import { ffmpegPath } from "./ingest";
import { ttsLanguage } from "./explain";
import { readJson, videoDir, writeJson } from "./paths";
import { getVideo, videoLanguage } from "./videos";

const run = promisify(execFile);
// Bumped when the way words are said changes (v2: Mandarin said in a carrier sentence), so older audio is made again.
const WORD_AUDIO_VERSION = "v2";

// Same model and settings as /ext/explain (known to work); the answer is a few short fields.
const MODEL = process.env.CLAUDE_WORD_MODEL ?? process.env.CLAUDE_MODEL ?? "claude-sonnet-5-5";
const TIMEOUT_MS = 7_000; // the extension gives up after 8 s

const SYSTEM = `A learner watching a video tapped one word in a line to see what it means. Explain that word as it is used in this line.

Reply only with JSON:
- "lemma": the dictionary form if it differs from the tapped word (infinitive, singular…), else "";
- "romanization": the word in Latin letters if it's in a non-Latin script (Hanyu Pinyin with tone marks, Hepburn romaji, Revised Romanization…), else "";
- "meaning": what the word means here, in plain English, a few words (e.g. "I want", "hard to chase");
- "note": one short, useful note (grammar, form, slang, tone, or how it combines with its neighbours in this line), or "".`;

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["lemma", "romanization", "meaning", "note"],
  properties: {
    lemma: { type: "string" },
    romanization: { type: "string" },
    meaning: { type: "string" },
    note: { type: "string" },
  },
} as const;

let anthropic: Anthropic | null = null;
function claude(): Anthropic {
  if (!process.env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY is not set in .env.server");
  return (anthropic ??= new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 0, timeout: TIMEOUT_MS }));
}

export type WordInput = { videoId?: string; segmentId?: number; line?: string; word?: string; index?: number };
type Cache = Record<string, WordGloss>;
const cacheFile = (videoId: string) => path.join(videoDir(videoId), "words.json");

/** A request that can't be answered: `status` 400 for bad input. */
class WordError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** POST /ext/word { videoId, segmentId, line, word, index } → WordGloss (the scroll's "tap a word"). */
export const extWord: ExtWord = async (req, res) => {
  if (!checkDemoKey(req, res)) return;
  try {
    res.json(await glossWord((req.body ?? {}) as WordInput));
  } catch (e) {
    if (e instanceof WordError) res.status(e.status).json({ error: e.message });
    else res.status(502).json({ error: String(e) });
  }
};

/** The same lookup for the /deck and /practice pages (a Wasp query, so no demo key in the page). */
export const getWordGloss: GetWordGloss<WordInput, WordGloss> = async (args) => {
  try {
    return await glossWord(args ?? {});
  } catch (e) {
    if (e instanceof WordError) throw new HttpError(e.status, e.message);
    throw new HttpError(502, "Couldn't look that word up right now");
  }
};

/**
 * Says a tapped word into outPath. Where the language has a carrier sentence (Mandarin), the word
 * is said at its end and cut out, which gets the tone right; otherwise, or if that fails, it's
 * said on its own.
 */
async function sayWord(word: string, lang: string | null, outPath: string): Promise<string> {
  try {
    const take = await speakInCarrier(word, lang);
    if (take) {
      const full = outPath.replace(/\.mp3$/, ".carrier.mp3");
      await fs.writeFile(full, take.audio);
      // A little before the word (its first consonant) to a little after (its tone dies away).
      const from = Math.max(0, take.start - 0.02);
      const len = take.end + 0.12 - from;
      await run(ffmpegPath(), ["-y", "-loglevel", "error", "-ss", from.toFixed(3), "-t", len.toFixed(3), "-i", full,
        "-af", `afade=t=in:d=0.015,afade=t=out:st=${Math.max(0, len - 0.04).toFixed(3)}:d=0.04`, "-c:a", "libmp3lame", "-b:a", "128k", outPath]);
      await fs.rm(full, { force: true });
      return outPath;
    }
  } catch (e) {
    console.error("[word] carrier TTS failed, saying the word on its own", e);
  }
  return speakIn(word, lang, outPath);
}

/** Explains one tapped word as it's used in its line; cached per video in data/{id}/words.json. */
async function glossWord(input: WordInput): Promise<WordGloss> {
  const { videoId, segmentId = -1, line, word, index = 0 } = input;
  if (!videoId || !line || !word || word.length > 60 || line.length > 500) {
    throw new WordError(400, "videoId, line and word required");
  }
  const key = `${segmentId}|${index}|${word}|${line}`;
  // The word is always said on its own by a native speaker of the video's language, so it's
  // pronounced properly (never cut out of the video's isolated dialogue). The voice and
  // WORD_AUDIO_VERSION are in the file name, so audio made the old way is made again.
  const lang = ttsLanguage(undefined, videoLanguage(videoId));
  const voiceTag = `${wordVoice(lang).slice(0, 8)}${WORD_AUDIO_VERSION}`;
  const speakWord = () =>
    sayWord(word, lang, path.join(videoDir(videoId), `word-${Math.max(segmentId, 0)}-${index}-${voiceTag}-${Date.now() % 1e6}.mp3`))
      .then((f) => `/media/${videoId}/${path.basename(f)}`)
      .catch((e) => {
        console.error("[word] TTS failed", e);
        return null;
      });

  const cached = readJson<Cache>(cacheFile(videoId), {})[key];
  if (cached?.audioUrl?.includes(`-${voiceTag}-`)) return cached;
  if (cached) {
    // Saved before every word got its own voice, or with an older voice: make it again.
    const withVoice = { ...cached, audioUrl: await speakWord() };
    if (withVoice.audioUrl) {
      const cache = readJson<Cache>(cacheFile(videoId), {});
      cache[key] = withVoice;
      writeJson(cacheFile(videoId), cache);
    }
    return withVoice;
  }

  const t0 = Date.now();
  const video = await getVideo(videoId);
  const voice = speakWord();

  try {
    const msg = await claude().beta.messages.create({
      model: MODEL,
      max_tokens: 300,
      system: SYSTEM,
      thinking: { type: "between_tools" }, // no thinking: latency-bound
      output_config: { effort: "low", format: { type: "json_schema", schema: SCHEMA } },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      messages: [{ role: "user", content: JSON.stringify({ video: video?.title ?? "", line, word, position: index }) }],
    });
    if (msg.stop_reason === "refusal") throw new Error("Claude declined");
    const text = msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    const out = JSON.parse(text) as { lemma: string; romanization: string; meaning: string; note: string };
    const lemma = out.lemma.trim();
    const romanization = hasNonLatin(word) ? out.romanization.trim() : "";
    const gloss: WordGloss = {
      word,
      ...(lemma && lemma.toLowerCase() !== word.toLowerCase() ? { lemma } : {}),
      ...(romanization ? { romanization } : {}),
      meaning: out.meaning.trim(),
      ...(out.note.trim() ? { note: out.note.trim() } : {}),
      audioUrl: await voice,
    };
    const cache = readJson<Cache>(cacheFile(videoId), {});
    cache[key] = gloss;
    writeJson(cacheFile(videoId), cache);
    console.log(`[word] ${videoId} "${word}" in ${Date.now() - t0}ms`);
    return gloss;
  } catch (e) {
    console.error("[word] failed", e);
    throw e;
  }
}
