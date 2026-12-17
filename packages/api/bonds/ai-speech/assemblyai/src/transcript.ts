/**
 * AssemblyAI transcript parsing and normalization to the
 * `@molecule/api-ai-speech` result shapes. Internal: not exported from the
 * package barrel.
 *
 * AssemblyAI times are integer MILLISECONDS; the core's are seconds. Its
 * speaker labels are letters (`"A"`, `"B"`, …); the core's are `speaker_<n>`,
 * numbered by who spoke first in the call.
 *
 * @module
 */

import type { TranscriptionSegment, TranscriptionWord } from '@molecule/api-ai-speech'

import { AssemblyAIApiError } from './errors.js'
import { isRecord } from './http.js'

/** A timed span of transcript text (a word, an utterance, or a sentence). */
export interface AssemblyAISpan {
  /** The text of the span. */
  text: string
  /** Start time in milliseconds. */
  start: number
  /** End time in milliseconds. */
  end: number
  /** AssemblyAI's speaker label (e.g. `"A"`), when diarization ran. */
  speaker: string | undefined
}

/** The fields of an AssemblyAI transcript this bond reads. */
export interface AssemblyAITranscript {
  /** Transcript id. */
  id: string
  /** `queued`, `processing`, `completed`, or `error`. */
  status: string
  /** The full transcript text (`''` when no speech was found). */
  text: string
  /** Word-level spans. */
  words: AssemblyAISpan[]
  /** Speaker turns (present when `speaker_labels` was on). */
  utterances: AssemblyAISpan[]
  /** The specified or detected language code (e.g. `"en_us"`, `"fr"`). */
  languageCode: string | undefined
  /** Audio duration in seconds. */
  audioDuration: number | undefined
  /** The failure message when `status` is `error`. */
  error: string | undefined
  /** Translations keyed by language code (from `speech_understanding` translation). */
  translatedTexts: Record<string, string>
}

/**
 * Builds the error for a 2xx response that is not the JSON AssemblyAI documents.
 *
 * @param status - HTTP status of the response.
 * @param route - The request, for the message.
 * @param what - What was missing or malformed.
 * @param transcriptId - The transcript id, when known.
 * @returns The `INVALID_RESPONSE` error.
 */
export function invalidResponse(
  status: number,
  route: string,
  what: string,
  transcriptId?: string,
): AssemblyAIApiError {
  return new AssemblyAIApiError({
    status,
    code: 'INVALID_RESPONSE',
    message: `AssemblyAI returned an unexpected response on ${route}: ${what}`,
    transcriptId,
  })
}

/**
 * Reads a finite number field.
 *
 * @param value - The raw field.
 * @returns The number, or `undefined` when absent or not finite.
 */
const finite = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

/**
 * Reads a non-empty string field.
 *
 * @param value - The raw field.
 * @returns The string, or `undefined` when absent or empty.
 */
const nonEmpty = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined

/**
 * Narrows a raw array of AssemblyAI words / utterances / sentences, dropping
 * entries without text or timestamps.
 *
 * @param value - The raw array field.
 * @returns The well-formed spans, in their original order.
 */
export function parseSpans(value: unknown): AssemblyAISpan[] {
  if (!Array.isArray(value)) return []
  const spans: AssemblyAISpan[] = []
  for (const item of value) {
    if (!isRecord(item) || typeof item.text !== 'string') continue
    const start = finite(item.start)
    const end = finite(item.end)
    if (start === undefined || end === undefined) continue
    spans.push({ text: item.text, start, end, speaker: nonEmpty(item.speaker) })
  }
  return spans
}

/**
 * Narrows a transcript response (`POST /transcript`, `GET /transcript/{id}`).
 *
 * @param data - The parsed JSON body.
 * @param status - HTTP status of the response.
 * @param route - The request, for error messages.
 * @returns The transcript fields this bond reads.
 * @throws {AssemblyAIApiError} `INVALID_RESPONSE` when `id` or `status` is missing.
 */
export function parseTranscript(
  data: unknown,
  status: number,
  route: string,
): AssemblyAITranscript {
  if (!isRecord(data)) throw invalidResponse(status, route, 'expected a transcript object')
  const id = nonEmpty(data.id)
  const jobStatus = nonEmpty(data.status)
  if (id === undefined || jobStatus === undefined) {
    throw invalidResponse(status, route, 'the transcript has no id or status', id)
  }
  const translatedTexts: Record<string, string> = {}
  if (isRecord(data.translated_texts)) {
    for (const [language, text] of Object.entries(data.translated_texts)) {
      if (typeof text === 'string') translatedTexts[language] = text
    }
  }
  return {
    id,
    status: jobStatus,
    text: typeof data.text === 'string' ? data.text : '',
    words: parseSpans(data.words),
    utterances: parseSpans(data.utterances),
    languageCode: nonEmpty(data.language_code),
    audioDuration: finite(data.audio_duration),
    error: nonEmpty(data.error),
    translatedTexts,
  }
}

/**
 * Reads `upload_url` from a `POST /upload` response.
 *
 * @param data - The parsed JSON body.
 * @param status - HTTP status of the response.
 * @returns The URL AssemblyAI stored the audio at.
 * @throws {AssemblyAIApiError} `INVALID_RESPONSE` when `upload_url` is missing.
 */
export function parseUploadUrl(data: unknown, status: number): string {
  const url = isRecord(data) ? nonEmpty(data.upload_url) : undefined
  if (url === undefined) throw invalidResponse(status, 'POST /upload', 'no upload_url')
  return url
}

/**
 * Reads the sentences from a `GET /transcript/{id}/sentences` response.
 *
 * @param data - The parsed JSON body.
 * @param status - HTTP status of the response.
 * @param transcriptId - The transcript id, for error messages.
 * @returns The sentence spans.
 * @throws {AssemblyAIApiError} `INVALID_RESPONSE` when `sentences` is not an array.
 */
export function parseSentences(
  data: unknown,
  status: number,
  transcriptId: string,
): AssemblyAISpan[] {
  if (!isRecord(data) || !Array.isArray(data.sentences)) {
    throw invalidResponse(
      status,
      'GET /transcript/{id}/sentences',
      'no sentences array',
      transcriptId,
    )
  }
  return parseSpans(data.sentences)
}

/**
 * Turns a caller's language code into AssemblyAI's form: lower case with
 * underscores (`'en-US'` → `'en_us'`, `'fr'` → `'fr'`).
 *
 * @param language - The caller's language code.
 * @returns The AssemblyAI `language_code`.
 */
export function toAssemblyAILanguage(language: string): string {
  return language.trim().toLowerCase().replace(/-/g, '_')
}

/**
 * Reduces an AssemblyAI language code to the core's ISO 639-1 form
 * (`'en_us'` → `'en'`).
 *
 * @param code - AssemblyAI's language code.
 * @returns The ISO 639-1 code, or `undefined` when none was given.
 */
export function toIsoLanguage(code: string | undefined): string | undefined {
  if (code === undefined) return undefined
  const base = code.trim().toLowerCase().split(/[_-]/)[0]
  return base ? base : undefined
}

/**
 * Creates a per-call speaker labeler: each distinct AssemblyAI label gets the
 * next `speaker_<n>`, in the order the labeler first sees it. Feed it spans in
 * time order so numbering follows who spoke first.
 *
 * @returns A function mapping an AssemblyAI label to a normalized one.
 */
export function createSpeakerLabeler(): (raw: string | undefined) => string | undefined {
  const labels = new Map<string, string>()
  return (raw) => {
    if (raw === undefined) return undefined
    let label = labels.get(raw)
    if (label === undefined) {
      label = `speaker_${labels.size}`
      labels.set(raw, label)
    }
    return label
  }
}

/**
 * Converts AssemblyAI words to core words (seconds, optional speaker labels).
 *
 * @param words - AssemblyAI word spans.
 * @param label - Speaker labeler, when diarization was requested.
 * @returns Core transcription words.
 */
export function toWords(
  words: AssemblyAISpan[],
  label?: (raw: string | undefined) => string | undefined,
): TranscriptionWord[] {
  return words.map((w) => {
    const speaker = label?.(w.speaker)
    return {
      word: w.text,
      start: w.start / 1000,
      end: w.end / 1000,
      ...(speaker !== undefined ? { speaker } : {}),
    }
  })
}

/**
 * Converts AssemblyAI utterances / sentences to core segments (seconds,
 * optional speaker labels).
 *
 * @param spans - AssemblyAI spans in time order.
 * @param label - Speaker labeler, when diarization was requested.
 * @returns Core transcription segments, numbered from 0.
 */
export function toSegments(
  spans: AssemblyAISpan[],
  label?: (raw: string | undefined) => string | undefined,
): TranscriptionSegment[] {
  return spans.map((s, id) => {
    const speaker = label?.(s.speaker)
    return {
      id,
      start: s.start / 1000,
      end: s.end / 1000,
      text: s.text,
      ...(speaker !== undefined ? { speaker } : {}),
    }
  })
}
