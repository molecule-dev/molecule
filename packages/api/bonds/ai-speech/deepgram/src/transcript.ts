/**
 * Maps Deepgram `/listen` responses to the `@molecule/api-ai-speech` result
 * shapes: transcripts, word and segment timings, normalized speaker labels,
 * SRT / WebVTT captions, and diarization spans. Internal: not exported from
 * the package barrel.
 *
 * @module
 */

import type {
  DiarizationSegment,
  TranscribeResult,
  TranscriptionFormat,
  TranscriptionSegment,
  TranscriptionWord,
} from '@molecule/api-ai-speech'

import { isRecord } from './http.js'

/** A word from `results.channels[0].alternatives[0].words`. */
export interface ListenWord {
  /** The word, in its punctuated form when Deepgram sent one. */
  word: string
  /** Start time in seconds. */
  start: number
  /** End time in seconds. */
  end: number
  /** Deepgram's raw speaker number, when a diarizer ran. */
  speaker?: number
}

/** An utterance from `results.utterances`. */
export interface ListenUtterance {
  /** Start time in seconds. */
  start: number
  /** End time in seconds. */
  end: number
  /** The utterance text. */
  transcript: string
  /** Deepgram's raw speaker number, when a diarizer ran. */
  speaker?: number
}

/** The parts of a `/listen` response this package reads. */
export interface ParsedListen {
  /** The full transcript of the first channel's best alternative. */
  transcript: string
  /** The language Deepgram detected (with `detect_language=true`). */
  detectedLanguage?: string
  /** Audio duration in seconds. */
  duration?: number
  /** Word timings, in time order. */
  words: ListenWord[]
  /** Utterances (with `utterances=true`), in time order. */
  utterances: ListenUtterance[]
}

/**
 * An empty transcript: what silence — or zero bytes of audio — transcribes to.
 *
 * @returns A fresh empty transcript.
 */
export const emptyListen = (): ParsedListen => ({ transcript: '', words: [], utterances: [] })

/**
 * Reads a time value. Deepgram sends numbers; its OpenAPI document types
 * them as float strings, so both are accepted.
 *
 * @param value - The raw value.
 * @returns The time in seconds, or `undefined` when it is not a finite number.
 */
const toSeconds = (value: unknown): number | undefined => {
  const seconds =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN
  return Number.isFinite(seconds) ? seconds : undefined
}

/**
 * Reads a raw speaker number.
 *
 * @param value - The raw value.
 * @returns The non-negative integer speaker number, or `undefined`.
 */
const toSpeaker = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined

/**
 * Reads one word entry.
 *
 * @param value - The raw entry.
 * @returns The word, or `undefined` when it has no text or timing.
 */
const toWord = (value: unknown): ListenWord | undefined => {
  if (!isRecord(value)) return undefined
  const text =
    typeof value.punctuated_word === 'string'
      ? value.punctuated_word
      : typeof value.word === 'string'
        ? value.word
        : undefined
  const start = toSeconds(value.start)
  const end = toSeconds(value.end)
  if (text === undefined || start === undefined || end === undefined) return undefined
  const speaker = toSpeaker(value.speaker)
  return speaker === undefined ? { word: text, start, end } : { word: text, start, end, speaker }
}

/**
 * Reads one utterance entry.
 *
 * @param value - The raw entry.
 * @returns The utterance, or `undefined` when it has no text or timing.
 */
const toUtterance = (value: unknown): ListenUtterance | undefined => {
  if (!isRecord(value) || typeof value.transcript !== 'string') return undefined
  const start = toSeconds(value.start)
  const end = toSeconds(value.end)
  if (start === undefined || end === undefined) return undefined
  const speaker = toSpeaker(value.speaker)
  const utterance: ListenUtterance = { start, end, transcript: value.transcript }
  if (speaker !== undefined) utterance.speaker = speaker
  return utterance
}

/**
 * Keeps the entries a reader accepted.
 *
 * @param values - Raw array (anything else reads as empty).
 * @param read - Reads one entry, or returns `undefined` to drop it.
 * @returns The accepted entries.
 */
const readAll = <T>(values: unknown, read: (value: unknown) => T | undefined): T[] =>
  Array.isArray(values) ? values.map(read).filter((item): item is T => item !== undefined) : []

/**
 * Reads a `/listen` response.
 *
 * @param json - The parsed response body.
 * @returns The parsed transcript, or `undefined` when the body has no `results` object.
 */
export function parseListenResponse(json: unknown): ParsedListen | undefined {
  if (!isRecord(json) || !isRecord(json.results)) return undefined
  const channels = Array.isArray(json.results.channels) ? json.results.channels : []
  const channel: unknown = channels[0]
  const alternatives =
    isRecord(channel) && Array.isArray(channel.alternatives) ? channel.alternatives : []
  const best: unknown = alternatives[0]
  const parsed: ParsedListen = {
    transcript: isRecord(best) && typeof best.transcript === 'string' ? best.transcript : '',
    words: readAll(isRecord(best) ? best.words : undefined, toWord),
    utterances: readAll(json.results.utterances, toUtterance),
  }
  if (isRecord(channel) && typeof channel.detected_language === 'string') {
    parsed.detectedLanguage = channel.detected_language
  }
  const duration = isRecord(json.metadata) ? toSeconds(json.metadata.duration) : undefined
  if (duration !== undefined) parsed.duration = duration
  return parsed
}

/**
 * Creates a per-call speaker labeler. Deepgram numbers speakers from 0 but does
 * not promise the order; the core promises labels numbered by who spoke FIRST,
 * so raw numbers are renumbered in order of first appearance.
 *
 * @returns A function mapping a raw speaker number to `speaker_<n>`.
 */
export function createSpeakerLabeler(): (raw: number | undefined) => string | undefined {
  const labels = new Map<number, string>()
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
 * Creates a labeler primed with the call's words, so numbering follows the
 * order speakers first appear in the audio.
 *
 * @param words - The call's words, in time order.
 * @returns The primed labeler.
 */
const primedLabeler = (words: ListenWord[]): ((raw: number | undefined) => string | undefined) => {
  const label = createSpeakerLabeler()
  for (const word of words) label(word.speaker)
  return label
}

/**
 * Formats a caption timestamp (`HH:MM:SS,mmm` for SRT, `HH:MM:SS.mmm` for WebVTT).
 *
 * @param seconds - Time in seconds.
 * @param separator - Separator before the milliseconds.
 * @returns The timestamp.
 */
export function formatTimestamp(seconds: number, separator: ',' | '.'): string {
  const totalMs = Math.max(0, Math.round(seconds * 1000))
  const hours = Math.floor(totalMs / 3_600_000)
  const minutes = Math.floor((totalMs % 3_600_000) / 60_000)
  const secs = Math.floor((totalMs % 60_000) / 1000)
  const ms = totalMs % 1000
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0')
  return `${pad(hours)}:${pad(minutes)}:${pad(secs)}${separator}${pad(ms, 3)}`
}

/**
 * Escapes WebVTT cue text (`&`, `<`, `>` are markup there).
 *
 * @param text - Plain text.
 * @returns The escaped text.
 */
const escapeVtt = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/**
 * Builds SRT or WebVTT captions from the utterances (or, when Deepgram sent none,
 * one cue spanning the words). Diarized cues name the speaker: a `<v speaker_0>`
 * voice tag in WebVTT, a `speaker_0: ` prefix in SRT.
 *
 * @param parsed - The parsed transcript.
 * @param format - `'srt'` or `'vtt'`.
 * @param diarize - Whether to name speakers.
 * @returns The caption file text (`''` for SRT and a bare header for WebVTT when nothing was said).
 */
export function toCaptions(parsed: ParsedListen, format: 'srt' | 'vtt', diarize: boolean): string {
  const first = parsed.words[0]
  const last = parsed.words[parsed.words.length - 1]
  const cues: ListenUtterance[] =
    parsed.utterances.length > 0
      ? parsed.utterances
      : first && last && parsed.transcript
        ? [{ start: first.start, end: last.end, transcript: parsed.transcript }]
        : []
  const label = primedLabeler(parsed.words)
  const separator = format === 'srt' ? ',' : '.'
  const blocks = cues.map((cue, index) => {
    const speaker = diarize ? label(cue.speaker) : undefined
    const timing = `${formatTimestamp(cue.start, separator)} --> ${formatTimestamp(cue.end, separator)}`
    if (format === 'vtt') {
      const text = escapeVtt(cue.transcript)
      return `${timing}\n${speaker ? `<v ${speaker}>${text}` : text}`
    }
    return `${index + 1}\n${timing}\n${speaker ? `${speaker}: ${cue.transcript}` : cue.transcript}`
  })
  if (format === 'vtt') return blocks.length > 0 ? `WEBVTT\n\n${blocks.join('\n\n')}\n` : 'WEBVTT\n'
  return blocks.length > 0 ? `${blocks.join('\n\n')}\n` : ''
}

/** How a transcription result is shaped. */
export interface TranscribeShape {
  /** The requested response format. */
  format: TranscriptionFormat
  /** Whether to include word timings. */
  words: boolean
  /** Whether to include segment timings. */
  segments: boolean
  /** Whether speaker labels were requested. */
  diarize: boolean
  /** The language the caller specified, if any. */
  language?: string
}

/**
 * Builds the core transcription result.
 *
 * - `text` → `{ text }`; `srt` / `vtt` → `{ text: <captions> }`.
 * - `json` / `verbose_json` → `text`, `language` (specified or detected),
 *   `duration`, plus `words` / `segments` when the shape asks for them, each
 *   with a normalized `speaker` when diarization was requested.
 *
 * @param parsed - The parsed transcript.
 * @param shape - The requested shape.
 * @returns The core result.
 */
export function toTranscribeResult(parsed: ParsedListen, shape: TranscribeShape): TranscribeResult {
  if (shape.format === 'text') return { text: parsed.transcript }
  if (shape.format === 'srt' || shape.format === 'vtt') {
    return { text: toCaptions(parsed, shape.format, shape.diarize) }
  }

  const result: TranscribeResult = { text: parsed.transcript }
  const language = shape.language ?? parsed.detectedLanguage
  if (language !== undefined) result.language = language
  if (parsed.duration !== undefined) result.duration = parsed.duration

  const label = primedLabeler(parsed.words)
  const speakerOf = (raw: number | undefined): { speaker?: string } => {
    const speaker = shape.diarize ? label(raw) : undefined
    return speaker === undefined ? {} : { speaker }
  }

  if (shape.words) {
    result.words = parsed.words.map((word): TranscriptionWord => ({
      word: word.word,
      start: word.start,
      end: word.end,
      ...speakerOf(word.speaker),
    }))
  }
  if (shape.segments) {
    result.segments = parsed.utterances.map((utterance, index): TranscriptionSegment => ({
      id: index,
      start: utterance.start,
      end: utterance.end,
      text: utterance.transcript,
      ...speakerOf(utterance.speaker),
    }))
  }
  return result
}

/**
 * Builds speaker spans from diarized words: consecutive words by the same
 * speaker merge into one span. Words without a speaker label are skipped.
 *
 * @param words - The call's words, in time order.
 * @returns Speaker spans in time order, labeled `speaker_<n>` by first appearance.
 */
export function toDiarizationSegments(words: ListenWord[]): DiarizationSegment[] {
  const label = createSpeakerLabeler()
  const segments: DiarizationSegment[] = []
  for (const word of words) {
    const speaker = label(word.speaker)
    if (speaker === undefined) continue
    const current = segments[segments.length - 1]
    if (current && current.speaker === speaker) {
      current.end = Math.max(current.end, word.end)
    } else {
      segments.push({ start: word.start, end: word.end, speaker })
    }
  }
  return segments
}
