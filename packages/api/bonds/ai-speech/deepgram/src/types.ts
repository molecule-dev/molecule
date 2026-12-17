/**
 * Deepgram speech provider configuration and wire types.
 *
 * @module
 */

import type {
  AISpeechProvider,
  DiarizeParams,
  DiarizeResult,
  SynthesizeParams,
  SynthesizeResult,
  TranscribeParams,
  TranscribeResult,
  TTSAudioFormat,
  VoiceInfo,
} from '@molecule/api-ai-speech'

/**
 * Deepgram batch diarizer version (`diarize_model`): `latest` follows Deepgram's
 * newest batch diarizer; `v1` / `v2` pin one.
 */
export type DeepgramDiarizeModel = 'latest' | 'v1' | 'v2'

/**
 * Configuration for the Deepgram speech provider. Every field is optional; the
 * API key and base URL fall back to `DEEPGRAM_API_KEY` / `DEEPGRAM_BASE_URL`,
 * read on every call (never at import time).
 */
export interface DeepgramSpeechConfig {
  /** Deepgram API key. Defaults to the `DEEPGRAM_API_KEY` env var, read per call. */
  apiKey?: string
  /**
   * API base URL including the version path. Defaults to the `DEEPGRAM_BASE_URL`
   * env var, then `https://api.deepgram.com/v1`.
   */
  baseUrl?: string
  /** Default speech-to-text model (`model` on `/listen`). Defaults to `'nova-3'`. */
  defaultSTTModel?: string
  /**
   * Default text-to-speech voice — a full Aura model id such as
   * `'aura-2-thalia-en'` (`model` on `/speak`). Defaults to `'aura-2-thalia-en'`.
   */
  defaultVoice?: string
  /** Default audio format for `synthesize`. Defaults to `'mp3'`. */
  defaultResponseFormat?: TTSAudioFormat
  /** Send `smart_format=true` (punctuation, numerals, dates). Defaults to `true`. */
  smartFormat?: boolean
  /**
   * Send `detect_language=true` when a call names no `language`. Defaults to
   * `true`; with `false`, Deepgram transcribes as English unless told otherwise.
   */
  detectLanguage?: boolean
  /** Diarizer used when diarization is requested. Defaults to `'latest'`. */
  diarizeModel?: DeepgramDiarizeModel
  /**
   * How many times a 429 / 502 / 503 / 504 response is retried (honoring
   * `Retry-After`, else exponential backoff from 1 s, capped at 30 s). Defaults to `2`.
   */
  maxRetries?: number
}

/**
 * A Deepgram error body. Deepgram answers in one of two JSON shapes — legacy
 * (`err_code` / `err_msg`) or modern (`category` / `message` / `details`) —
 * both with a `request_id`.
 */
export interface DeepgramErrorBody {
  /** Legacy machine-readable error code (e.g. `INVALID_AUTH`). */
  err_code?: string
  /** Legacy human-readable error message. */
  err_msg?: string
  /** Modern machine-readable error category. */
  category?: string
  /** Modern human-readable error message. */
  message?: string
  /** Modern extra description of the error. */
  details?: string
  /** Deepgram request id — quote it to Deepgram support. */
  request_id?: string
}

/**
 * The capabilities the Deepgram provider implements. It is assignable to the
 * core `AISpeechProvider`; its methods are required here so code holding this
 * type needs no feature detection. Not implemented: `translate`,
 * `synthesizeSpeech`, `synthesizeStream`, `transcribeStream`.
 */
export interface DeepgramSpeechProvider extends AISpeechProvider {
  /** Provider name identifier (`'deepgram'`). */
  readonly name: string
  /**
   * Convert text to speech with an Aura voice (`POST /speak`).
   *
   * @param params - Synthesis parameters; `voice` (or `model`) is a full Aura model id.
   * @returns The audio bytes and their content type.
   */
  synthesize(params: SynthesizeParams): Promise<SynthesizeResult>
  /**
   * Transcribe recorded audio (`POST /listen`).
   *
   * @param params - Transcription parameters.
   * @returns The transcript, shaped by `responseFormat` and `timestampGranularity`.
   */
  transcribe(params: TranscribeParams): Promise<TranscribeResult>
  /**
   * Label who spoke when (`POST /listen` with a diarizer), without returning text.
   *
   * @param params - Diarization parameters.
   * @returns Speaker spans in time order.
   */
  diarize(params: DiarizeParams): Promise<DiarizeResult>
  /**
   * List the Aura text-to-speech voices (`GET /models`).
   *
   * @returns One entry per voice; pass `voiceId` as `synthesize({ voice })`.
   */
  listVoices(): Promise<VoiceInfo[]>
}
