/**
 * AssemblyAI speech provider configuration and public types.
 *
 * @module
 */

import type {
  AISpeechProvider,
  DiarizeParams,
  DiarizeResult,
  TranscribeParams,
  TranscribeResult,
  TranslateParams,
  TranslateResult,
} from '@molecule/api-ai-speech'

/**
 * Configuration for the AssemblyAI speech provider.
 *
 * Every field is optional. The API key and base URL fall back to the
 * environment, which is read on EVERY call (never at import time), so a
 * secret resolved into `process.env` after startup is picked up.
 */
export interface AssemblyAISpeechConfig {
  /** AssemblyAI API key. Defaults to the `ASSEMBLYAI_API_KEY` env var. */
  apiKey?: string
  /**
   * API base URL, including the `/v2` path. Defaults to the `ASSEMBLYAI_BASE_URL`
   * env var, then `https://api.assemblyai.com/v2` (EU: `https://api.eu.assemblyai.com/v2`).
   */
  baseUrl?: string
  /**
   * Speech model sent as `speech_models: [model]` when a call names none
   * (e.g. `'assemblyai-stt-3-7'` or `'universal-2'`). Omitted: AssemblyAI's
   * account default.
   */
  defaultSTTModel?: string
  /** Milliseconds between transcript status polls. Defaults to 3000. */
  pollIntervalMs?: number
  /**
   * Longest a whole call (upload, queueing, processing, polling) may take, in
   * milliseconds. Defaults to 600000 (10 minutes). Past it the call throws an
   * `AssemblyAIApiError` with code `'TIMEOUT'`.
   */
  timeoutMs?: number
  /** Retries for a rate-limited (429) or unavailable (503) response. Defaults to 3. */
  maxRetries?: number
}

/**
 * The AssemblyAI speech provider: the `AISpeechProvider` subset it implements,
 * with those methods non-optional so direct callers need no feature check.
 */
export interface AssemblyAISpeechProvider extends AISpeechProvider {
  /** Provider name identifier. */
  readonly name: 'assemblyai'

  /**
   * Transcribe audio in its own language.
   *
   * @param params - Transcription parameters.
   * @returns The transcript, with timestamps and speaker labels when requested.
   */
  transcribe(params: TranscribeParams): Promise<TranscribeResult>

  /**
   * Translate audio in any supported language to English text.
   *
   * @param params - Translation parameters.
   * @returns The English text plus the detected source language.
   */
  translate(params: TranslateParams): Promise<TranslateResult>

  /**
   * Label who spoke when (AssemblyAI transcribes to do it; billed as a transcription).
   *
   * @param params - Diarization parameters.
   * @returns Speaker spans in time order.
   */
  diarize(params: DiarizeParams): Promise<DiarizeResult>
}

/** AssemblyAI's JSON error body, e.g. `{ "error": "Authentication error, API token missing/invalid" }`. */
export interface AssemblyAIErrorBody {
  /** Human-readable error message. */
  error?: string
  /** `'error'` when present. */
  status?: string
}
