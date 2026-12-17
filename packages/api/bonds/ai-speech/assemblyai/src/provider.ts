/**
 * AssemblyAI implementation of `AISpeechProvider`.
 *
 * Each call uploads the audio (`POST /upload`), creates a transcript job
 * (`POST /transcript`) and polls `GET /transcript/{id}` until it is
 * `completed` or `error`, then maps the result to the core shapes.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import type {
  DiarizationSegment,
  DiarizeParams,
  DiarizeResult,
  TranscribeParams,
  TranscribeResult,
  TranslateParams,
  TranslateResult,
} from '@molecule/api-ai-speech'
import { trackBondFailure } from '@molecule/api-analytics'

import { ASSEMBLYAI_DEFAULT_POLL_INTERVAL_MS } from './constants.js'
import { AssemblyAIApiError } from './errors.js'
import type { AssemblyAICall, AssemblyAIJsonResponse } from './http.js'
import { openCall, request, requestJson, sleep, timeoutError } from './http.js'
import type { AssemblyAITranscript } from './transcript.js'
import {
  createSpeakerLabeler,
  invalidResponse,
  parseSentences,
  parseTranscript,
  parseUploadUrl,
  toAssemblyAILanguage,
  toIsoLanguage,
  toSegments,
  toWords,
} from './transcript.js'
import type { AssemblyAISpeechConfig, AssemblyAISpeechProvider } from './types.js'

/** The bond id reported to `trackBondFailure`. */
const BOND_ID = 'ai-speech-assemblyai'

/** The only target language the core's `translate` asks for. */
const TRANSLATION_TARGET = 'en'

/** Transcript-job request fields (everything in `POST /transcript` besides `audio_url`). */
type JobFields = Record<string, unknown>

/** A completed transcript plus the HTTP status of the response that carried it. */
interface CompletedJob {
  /** The completed transcript. */
  transcript: AssemblyAITranscript
  /** HTTP status of the response that reported completion. */
  status: number
}

/**
 * Throws when a numeric config field is not a non-negative (integer) number.
 *
 * @param name - The config field name, for the message.
 * @param value - The configured value.
 * @param integer - Whether the value must be an integer.
 * @throws {RangeError} When the value is invalid.
 */
function assertNonNegative(name: string, value: number | undefined, integer: boolean): void {
  if (value === undefined) return
  if (!Number.isFinite(value) || value < 0 || (integer && !Number.isInteger(value))) {
    throw new RangeError(
      `AssemblyAI config.${name} must be a non-negative ${integer ? 'integer' : 'number'} (got ${value})`,
    )
  }
}

/**
 * Throws when `maxSpeakers` is set but is not a positive integer.
 *
 * @param maxSpeakers - The caller's upper bound on speakers.
 * @throws {RangeError} When the value is invalid.
 */
function assertMaxSpeakers(maxSpeakers: number | undefined): void {
  if (maxSpeakers !== undefined && (!Number.isInteger(maxSpeakers) || maxSpeakers < 1)) {
    throw new RangeError(`maxSpeakers must be a positive integer (got ${maxSpeakers})`)
  }
}

/**
 * A view of the audio as a `Uint8Array` over a plain `ArrayBuffer` (what
 * `fetch` accepts), copying only when the bytes live in a `SharedArrayBuffer`.
 *
 * @param audio - The caller's audio bytes.
 * @returns The bytes to upload.
 */
function toBytes(audio: Uint8Array | Buffer): Uint8Array<ArrayBuffer> {
  const { buffer } = audio
  return buffer instanceof ArrayBuffer
    ? new Uint8Array(buffer, audio.byteOffset, audio.byteLength)
    : new Uint8Array(audio)
}

/**
 * The API path of one transcript.
 *
 * @param id - The transcript id.
 * @returns The path below the base URL.
 */
const transcriptPath = (id: string): string => `/transcript/${encodeURIComponent(id)}`

/**
 * The `trackBondFailure` error name for a failed call: one class per failure
 * kind and HTTP status, so a burst of 401s and a burst of 500s alert separately.
 *
 * @param error - The failure.
 * @returns A class-stable error name.
 */
function failureName(error: AssemblyAIApiError): string {
  switch (error.code) {
    case 'INVALID_RESPONSE':
      return 'AssemblyAIInvalidResponse'
    case 'TRANSCRIPT_ERROR':
      return 'AssemblyAITranscriptError'
    case 'TRANSLATION_FAILED':
      return 'AssemblyAITranslationFailed'
    case 'TIMEOUT':
      return 'AssemblyAITimeout'
    default:
      return error.status === 0 ? 'AssemblyAINetworkError' : `AssemblyAIHttp${error.status}`
  }
}

/**
 * Runs the vendor-facing part of a call, reporting any failure through
 * `trackBondFailure` before rethrowing it unchanged.
 *
 * @param operation - The provider method being run.
 * @param run - The vendor-facing work.
 * @returns What `run` returns.
 */
async function tracked<T>(
  operation: 'transcribe' | 'translate' | 'diarize',
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof AssemblyAIApiError) {
      // A network failure's low-level code (ECONNREFUSED, ENOTFOUND, …) is
      // class-stable context; nothing request-specific goes in `detail`.
      const detail = error.status === 0 && error.code !== 'TIMEOUT' ? error.code : undefined
      trackBondFailure({
        bond: BOND_ID,
        operation,
        error: { name: failureName(error) },
        ...(detail !== undefined ? { detail } : {}),
      })
    } else {
      trackBondFailure({ bond: BOND_ID, operation, error })
    }
    throw error
  }
}

/**
 * `speech_models` for the call, when a model was named.
 *
 * @param model - The model to use, if any.
 * @returns The request fields.
 */
const modelFields = (model: string | undefined): JobFields =>
  model ? { speech_models: [model] } : {}

/**
 * `language_code` when the caller named a language, otherwise automatic
 * language detection (so the result reports the detected language).
 *
 * @param language - The caller's language code, if any.
 * @returns The request fields.
 */
const languageFields = (language: string | undefined): JobFields =>
  language !== undefined && language.trim() !== ''
    ? { language_code: toAssemblyAILanguage(language) }
    : { language_detection: true }

/**
 * `prompt` / `temperature` when given (AssemblyAI applies both on AssemblyAI-STT-3.7 only).
 *
 * @param prompt - Context or spelling hints, if any.
 * @param temperature - Sampling temperature, if any.
 * @returns The request fields.
 */
const promptFields = (prompt: string | undefined, temperature: number | undefined): JobFields => ({
  ...(prompt !== undefined ? { prompt } : {}),
  ...(temperature !== undefined ? { temperature } : {}),
})

/**
 * Speaker diarization fields: `speaker_labels`, plus a hard upper bound on
 * speakers when given.
 *
 * @param maxSpeakers - Upper bound on distinct speakers, if any.
 * @returns The request fields.
 */
const speakerFields = (maxSpeakers: number | undefined): JobFields => ({
  speaker_labels: true,
  ...(maxSpeakers !== undefined ? { speaker_options: { max_speakers_expected: maxSpeakers } } : {}),
})

/**
 * Creates an AssemblyAI speech provider.
 *
 * Nothing is read up front: the API key and base URL come from `config` or the
 * environment on every call.
 *
 * @param config - Optional configuration (API key, base URL, model, polling, retries).
 * @returns An `AISpeechProvider` implementing `transcribe`, `translate` and `diarize`.
 * @throws {RangeError} When `pollIntervalMs`, `timeoutMs` or `maxRetries` is negative (or `maxRetries` not an integer).
 */
export function createProvider(config: AssemblyAISpeechConfig = {}): AssemblyAISpeechProvider {
  assertNonNegative('pollIntervalMs', config.pollIntervalMs, false)
  assertNonNegative('timeoutMs', config.timeoutMs, false)
  assertNonNegative('maxRetries', config.maxRetries, true)
  const pollIntervalMs = config.pollIntervalMs ?? ASSEMBLYAI_DEFAULT_POLL_INTERVAL_MS

  /**
   * Uploads the audio, creates the transcript job and polls it to completion.
   *
   * @param call - The call settings.
   * @param audio - The audio bytes.
   * @param fields - Transcript-job request fields.
   * @returns The completed transcript.
   * @throws {AssemblyAIApiError} `TRANSCRIPT_ERROR` when the job fails, `TIMEOUT` past the deadline.
   */
  async function runJob(
    call: AssemblyAICall,
    audio: Uint8Array | Buffer,
    fields: JobFields,
  ): Promise<CompletedJob> {
    const uploaded = await requestJson(call, {
      method: 'POST',
      path: '/upload',
      route: 'POST /upload',
      binary: toBytes(audio),
    })
    const audioUrl = parseUploadUrl(uploaded.data, uploaded.status)

    const created = await requestJson(call, {
      method: 'POST',
      path: '/transcript',
      route: 'POST /transcript',
      json: { audio_url: audioUrl, ...fields },
    })
    let status = created.status
    let transcript = parseTranscript(created.data, status, 'POST /transcript')

    for (;;) {
      if (transcript.status === 'completed') return { transcript, status }
      if (transcript.status === 'error') {
        throw new AssemblyAIApiError({
          status,
          code: 'TRANSCRIPT_ERROR',
          message: `AssemblyAI transcript ${transcript.id} failed: ${transcript.error ?? 'no error message'}`,
          body: {
            status: 'error',
            ...(transcript.error !== undefined ? { error: transcript.error } : {}),
          },
          transcriptId: transcript.id,
        })
      }
      const remaining = call.deadline - Date.now()
      if (remaining <= 0) throw timeoutError(transcript.id)
      await sleep(Math.min(pollIntervalMs, remaining))

      let polled: AssemblyAIJsonResponse
      try {
        polled = await requestJson(call, {
          method: 'GET',
          path: transcriptPath(transcript.id),
          route: 'GET /transcript/{id}',
        })
      } catch (error) {
        // An in-flight poll cancelled by the deadline: name the transcript.
        if (error instanceof AssemblyAIApiError && error.code === 'TIMEOUT') {
          throw timeoutError(transcript.id, error.cause)
        }
        throw error
      }
      status = polled.status
      transcript = parseTranscript(polled.data, status, 'GET /transcript/{id}')
    }
  }

  /**
   * Transcribes audio in its own language.
   *
   * @param params - Transcription parameters.
   * @returns The transcript, with timestamps and speaker labels when requested.
   */
  async function transcribe(params: TranscribeParams): Promise<TranscribeResult> {
    const diarize = params.diarize === true
    if (diarize) assertMaxSpeakers(params.maxSpeakers)
    const call = openCall(config)
    const format = params.responseFormat ?? 'json'
    if (params.audio.byteLength === 0) return { text: '' }

    return tracked('transcribe', async () => {
      const granularity = params.timestampGranularity
      const { transcript } = await runJob(call, params.audio, {
        ...modelFields(params.model ?? config.defaultSTTModel),
        ...languageFields(params.language),
        ...promptFields(params.prompt, params.temperature),
        ...(diarize ? speakerFields(params.maxSpeakers) : {}),
      })

      if (format === 'srt' || format === 'vtt') {
        const { text } = await request(call, {
          method: 'GET',
          path: `${transcriptPath(transcript.id)}/${format}`,
          route: `GET /transcript/{id}/${format}`,
        })
        return { text }
      }

      const result: TranscribeResult = { text: transcript.text }
      if (format === 'text') return result

      const language = toIsoLanguage(transcript.languageCode)
      if (language !== undefined) result.language = language
      if (transcript.audioDuration !== undefined) result.duration = transcript.audioDuration

      // Utterances first, then words: both run in time order, so labels are
      // numbered by who spoke first either way.
      const label = diarize ? createSpeakerLabeler() : undefined
      if (diarize) {
        result.segments = toSegments(transcript.utterances, label)
      } else if (granularity === 'segment' || granularity === 'both') {
        const { status, data } = await requestJson(call, {
          method: 'GET',
          path: `${transcriptPath(transcript.id)}/sentences`,
          route: 'GET /transcript/{id}/sentences',
        })
        result.segments = toSegments(parseSentences(data, status, transcript.id))
      }
      if (diarize || granularity === 'word' || granularity === 'both') {
        result.words = toWords(transcript.words, label)
      }
      return result
    })
  }

  /**
   * Translates audio in any supported language to English text.
   *
   * @param params - Translation parameters.
   * @returns The English text plus the detected source language.
   * @throws {TypeError} For `responseFormat` `'srt'` / `'vtt'` (AssemblyAI translates text only).
   */
  async function translate(params: TranslateParams): Promise<TranslateResult> {
    const format = params.responseFormat ?? 'json'
    if (format === 'srt' || format === 'vtt') {
      throw new TypeError(
        `AssemblyAI translation returns plain text only — use responseFormat 'json' or 'text', not '${format}'`,
      )
    }
    const call = openCall(config)
    if (params.audio.byteLength === 0) return { text: '' }

    return tracked('translate', async () => {
      const { transcript, status } = await runJob(call, params.audio, {
        ...modelFields(params.model ?? config.defaultSTTModel),
        language_detection: true,
        ...promptFields(params.prompt, params.temperature),
        speech_understanding: {
          request: { translation: { target_languages: [TRANSLATION_TARGET] } },
        },
      })

      const language = toIsoLanguage(transcript.languageCode)
      // AssemblyAI skips (and does not bill) a translation into the audio's own
      // language, so English audio — or no speech at all — has no translated text.
      const english =
        transcript.translatedTexts[TRANSLATION_TARGET] ??
        (language === TRANSLATION_TARGET || transcript.text.trim() === ''
          ? transcript.text
          : undefined)
      if (english === undefined) {
        throw new AssemblyAIApiError({
          status,
          code: 'TRANSLATION_FAILED',
          message: `AssemblyAI transcript ${transcript.id} completed without an English translation`,
          transcriptId: transcript.id,
        })
      }

      const result: TranslateResult = { text: english }
      if (format === 'text') return result
      if (language !== undefined) result.language = language
      if (transcript.audioDuration !== undefined) result.duration = transcript.audioDuration
      return result
    })
  }

  /**
   * Labels who spoke when. AssemblyAI has no diarize-only endpoint: this runs a
   * transcription with speaker labels (billed as one) and returns the speaker
   * turns without their text.
   *
   * @param params - Diarization parameters.
   * @returns Speaker spans in time order, labelled `speaker_<n>` by who spoke first.
   */
  async function diarize(params: DiarizeParams): Promise<DiarizeResult> {
    assertMaxSpeakers(params.maxSpeakers)
    const call = openCall(config)
    if (params.audio.byteLength === 0) return { segments: [] }

    return tracked('diarize', async () => {
      const { transcript, status } = await runJob(call, params.audio, {
        ...modelFields(config.defaultSTTModel),
        language_detection: true,
        ...speakerFields(params.maxSpeakers),
      })
      const label = createSpeakerLabeler()
      const segments: DiarizationSegment[] = []
      for (const utterance of transcript.utterances) {
        const speaker = label(utterance.speaker)
        if (speaker === undefined) {
          throw invalidResponse(
            status,
            'GET /transcript/{id}',
            'an utterance has no speaker label',
            transcript.id,
          )
        }
        segments.push({ start: utterance.start / 1000, end: utterance.end / 1000, speaker })
      }
      return { segments }
    })
  }

  return { name: 'assemblyai', transcribe, translate, diarize }
}

/**
 * The default AssemblyAI provider. Safe to import anywhere on the server: it
 * reads `ASSEMBLYAI_API_KEY` / `ASSEMBLYAI_BASE_URL` on each call, not at import.
 */
export const provider: AssemblyAISpeechProvider = createProvider()
