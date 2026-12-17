/**
 * Deepgram implementation of AISpeechProvider.
 *
 * Uses Deepgram's REST API through global `fetch`: Nova speech-to-text and
 * diarization (`POST /listen`), Aura text-to-speech (`POST /speak`), and the
 * voice catalog (`GET /models`).
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import type { TTSAudioFormat, VoiceInfo } from '@molecule/api-ai-speech'

import {
  DEEPGRAM_DEFAULT_DIARIZE_MODEL,
  DEEPGRAM_DEFAULT_STT_MODEL,
  DEEPGRAM_DEFAULT_VOICE,
} from './constants.js'
import { DeepgramApiError } from './errors.js'
import {
  deepgramFetch,
  invalidResponse,
  isRecord,
  readJson,
  resolveApiKey,
  withFailureTelemetry,
} from './http.js'
import {
  emptyListen,
  type ParsedListen,
  parseListenResponse,
  toDiarizationSegments,
  toTranscribeResult,
  type TranscribeShape,
} from './transcript.js'
import type { DeepgramSpeechConfig, DeepgramSpeechProvider } from './types.js'

/**
 * The Content-Type Deepgram's own SDK sends with uploaded audio: Deepgram
 * detects the container (wav, mp3, webm, m4a, ogg, flac, …) from the bytes.
 */
const AUDIO_UPLOAD_CONTENT_TYPE = 'deepgram/audio+video'

/** `/speak` output settings for each core audio format, and the content type to report. */
const TTS_FORMATS: Record<
  TTSAudioFormat,
  { encoding: string; container?: string; contentType: string }
> = {
  mp3: { encoding: 'mp3', contentType: 'audio/mpeg' },
  opus: { encoding: 'opus', contentType: 'audio/ogg' },
  aac: { encoding: 'aac', contentType: 'audio/aac' },
  flac: { encoding: 'flac', contentType: 'audio/flac' },
  wav: { encoding: 'linear16', container: 'wav', contentType: 'audio/wav' },
  pcm: { encoding: 'linear16', container: 'none', contentType: 'audio/pcm' },
}

/** Advice for Deepgram's 413 on `/speak`. */
const TTS_LENGTH_HINT =
  'Deepgram text-to-speech accepts at most 2,000 characters per request; split the text at sentence boundaries and synthesize each part'

/**
 * Whether a value names one of the core TTS formats.
 *
 * @param value - The requested format.
 * @returns `true` for `mp3`, `opus`, `aac`, `flac`, `wav` or `pcm`.
 */
const isTtsFormat = (value: string): value is TTSAudioFormat => Object.hasOwn(TTS_FORMATS, value)

/**
 * Wraps audio bytes as a request body without copying when the bytes live in
 * a plain `ArrayBuffer` (a `Buffer` from the pool included — the view keeps
 * its offset and length).
 *
 * @param audio - The audio bytes.
 * @returns A view `fetch` accepts as a body.
 */
const toUploadBody = (audio: Uint8Array): Uint8Array<ArrayBuffer> =>
  audio.buffer instanceof ArrayBuffer
    ? new Uint8Array(audio.buffer, audio.byteOffset, audio.byteLength)
    : new Uint8Array(audio)

/**
 * Splits a prompt into Deepgram key terms: one per comma, semicolon or line.
 *
 * @param prompt - The caller's prompt.
 * @returns The non-empty trimmed terms.
 */
const keyTermsOf = (prompt: string | undefined): string[] =>
  prompt
    ? prompt
        .split(/[\n,;]/)
        .map((term) => term.trim())
        .filter((term) => term.length > 0)
    : []

/**
 * Maps one `/models` text-to-speech entry to the core voice shape.
 *
 * @param value - A raw entry of the `tts` array.
 * @returns The voice, or `undefined` when the entry has no `canonical_name`.
 */
const toVoiceInfo = (value: unknown): VoiceInfo | undefined => {
  if (!isRecord(value) || typeof value.canonical_name !== 'string' || !value.canonical_name) {
    return undefined
  }
  const name = typeof value.name === 'string' && value.name ? value.name : value.canonical_name
  const voice: VoiceInfo = {
    voiceId: value.canonical_name,
    name: name.charAt(0).toUpperCase() + name.slice(1),
  }
  if (typeof value.architecture === 'string') voice.category = value.architecture
  const languages = Array.isArray(value.languages)
    ? value.languages.filter((language): language is string => typeof language === 'string')
    : []
  if (languages.length > 0) voice.languages = languages

  const metadata = isRecord(value.metadata) ? value.metadata : {}
  const labels: Record<string, string> = {}
  for (const key of ['accent', 'age'] as const) {
    const label = metadata[key]
    if (typeof label === 'string' && label) labels[key] = label
  }
  for (const key of ['tags', 'use_cases'] as const) {
    const list = metadata[key]
    const items = Array.isArray(list)
      ? list.filter((item): item is string => typeof item === 'string')
      : []
    if (items.length > 0) labels[key] = items.join(', ')
  }
  if (Object.keys(labels).length > 0) voice.labels = labels
  if (typeof metadata.sample === 'string' && metadata.sample) voice.previewUrl = metadata.sample
  return voice
}

/**
 * Creates a Deepgram speech provider. Nothing is read up front: the API key
 * and base URL are resolved on every call (config first, then
 * `DEEPGRAM_API_KEY` / `DEEPGRAM_BASE_URL`), so secrets resolved after import
 * are honored.
 *
 * @param config - Optional overrides (API key, base URL, default models, retries).
 * @returns A provider implementing `synthesize`, `transcribe`, `diarize` and `listVoices`.
 * @throws {TypeError} When `config.maxRetries` is not a non-negative integer.
 */
export function createProvider(config: DeepgramSpeechConfig = {}): DeepgramSpeechProvider {
  if (
    config.maxRetries !== undefined &&
    (!Number.isInteger(config.maxRetries) || config.maxRetries < 0)
  ) {
    throw new TypeError(
      `Deepgram maxRetries must be a non-negative integer, got ${String(config.maxRetries)}`,
    )
  }

  /**
   * Builds the `/listen` query string.
   *
   * @param options - What the call needs.
   * @param options.model - Requested model, if any.
   * @param options.language - Requested language, if any.
   * @param options.prompt - Requested prompt, if any (sent as key terms).
   * @param options.diarize - Whether to run a diarizer.
   * @param options.utterances - Whether to request utterances (segments).
   * @param options.format - Whether to apply smart formatting (when configured).
   * @returns The query.
   */
  const listenQuery = (options: {
    model?: string
    language?: string
    prompt?: string
    diarize: boolean
    utterances: boolean
    format: boolean
  }): URLSearchParams => {
    const model = options.model ?? config.defaultSTTModel ?? DEEPGRAM_DEFAULT_STT_MODEL
    const query = new URLSearchParams({ model })
    if (options.format && config.smartFormat !== false) query.set('smart_format', 'true')
    if (options.language) query.set('language', options.language)
    else if (config.detectLanguage !== false) query.set('detect_language', 'true')
    if (options.diarize) {
      query.set('diarize_model', config.diarizeModel ?? DEEPGRAM_DEFAULT_DIARIZE_MODEL)
    }
    if (options.utterances) query.set('utterances', 'true')
    // Nova-3 boosts terms with `keyterm`; older models take `keywords` instead.
    const termParam = model.startsWith('nova-3') ? 'keyterm' : 'keywords'
    for (const term of keyTermsOf(options.prompt)) query.append(termParam, term)
    return query
  }

  /**
   * Uploads audio to `/listen` and reads the transcript. Zero bytes of audio
   * transcribe to an empty transcript without a (billed) request.
   *
   * @param audio - The audio bytes.
   * @param query - The `/listen` query.
   * @returns The parsed transcript.
   */
  const listen = async (audio: Uint8Array, query: URLSearchParams): Promise<ParsedListen> => {
    resolveApiKey(config)
    if (audio.byteLength === 0) return emptyListen()
    const response = await deepgramFetch(config, {
      path: '/listen',
      method: 'POST',
      query,
      headers: { 'Content-Type': AUDIO_UPLOAD_CONTENT_TYPE },
      body: toUploadBody(audio),
    })
    const parsed = parseListenResponse(await readJson(response))
    if (!parsed) throw invalidResponse(response.status, 'the body has no results object')
    return parsed
  }

  return {
    name: 'deepgram',

    synthesize: (params) =>
      withFailureTelemetry('synthesize', async () => {
        if (!params.input.trim()) {
          throw new TypeError('Deepgram synthesize needs non-empty input text')
        }
        const formatName = params.responseFormat ?? config.defaultResponseFormat ?? 'mp3'
        if (!isTtsFormat(formatName)) {
          throw new TypeError(
            `Deepgram synthesize does not support responseFormat '${String(formatName)}' — use one of ${Object.keys(TTS_FORMATS).join(', ')}`,
          )
        }
        const format = TTS_FORMATS[formatName]
        const query = new URLSearchParams({
          model: params.voice ?? params.model ?? config.defaultVoice ?? DEEPGRAM_DEFAULT_VOICE,
          encoding: format.encoding,
        })
        if (format.container) query.set('container', format.container)
        if (params.speed !== undefined) query.set('speed', String(params.speed))

        const response = await deepgramFetch(config, {
          path: '/speak',
          method: 'POST',
          query,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: params.input }),
          hintForStatus: (status) => (status === 413 ? TTS_LENGTH_HINT : undefined),
        })
        const audio = new Uint8Array(await response.arrayBuffer())
        if (audio.byteLength === 0)
          throw invalidResponse(response.status, 'the audio body is empty')
        const header = response.headers.get('content-type')
        return {
          audio,
          contentType: header && /^audio\//i.test(header) ? header : format.contentType,
        }
      }),

    transcribe: (params) =>
      withFailureTelemetry('transcribe', async () => {
        const format = params.responseFormat ?? 'verbose_json'
        const granularity = params.timestampGranularity
        // Plain text drops speaker labels, so a diarizer would be billed for nothing.
        const diarize = params.diarize === true && format !== 'text'
        const detailed = granularity === undefined && (format === 'verbose_json' || diarize)
        const shape: TranscribeShape = {
          format,
          diarize,
          words: granularity === 'word' || granularity === 'both' || detailed,
          segments: granularity === 'segment' || granularity === 'both' || detailed,
          ...(params.language ? { language: params.language } : {}),
        }
        const captions = format === 'srt' || format === 'vtt'
        const query = listenQuery({
          model: params.model,
          language: params.language,
          prompt: params.prompt,
          diarize,
          utterances: captions || (format !== 'text' && shape.segments),
          format: true,
        })
        return toTranscribeResult(await listen(params.audio, query), shape)
      }),

    diarize: (params) =>
      withFailureTelemetry('diarize', async () => {
        const parsed = await listen(
          params.audio,
          listenQuery({ diarize: true, utterances: false, format: false }),
        )
        const segments = toDiarizationSegments(parsed.words)
        if (segments.length === 0 && parsed.words.length > 0) {
          const diarizeModel = config.diarizeModel ?? DEEPGRAM_DEFAULT_DIARIZE_MODEL
          throw new DeepgramApiError({
            status: 200,
            code: 'NO_SPEAKER_LABELS',
            message: `Deepgram transcribed the audio but returned no speaker labels: the deployment has no diarizer for diarize_model=${diarizeModel} (self-hosted: set diarizeModel to a diarizer it serves, e.g. 'v2')`,
          })
        }
        return { segments }
      }),

    listVoices: () =>
      withFailureTelemetry('listVoices', async () => {
        const response = await deepgramFetch(config, { path: '/models', method: 'GET' })
        const json = await readJson(response)
        if (!isRecord(json)) throw invalidResponse(response.status, 'the body is not a JSON object')
        return Array.isArray(json.tts)
          ? json.tts.map(toVoiceInfo).filter((voice): voice is VoiceInfo => voice !== undefined)
          : []
      }),
  }
}

/**
 * The provider implementation, ready to bond: `setProvider(provider)`. It reads
 * `DEEPGRAM_API_KEY` / `DEEPGRAM_BASE_URL` on each call, never at import time.
 */
export const provider: DeepgramSpeechProvider = createProvider()
