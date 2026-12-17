/**
 * AssemblyAI ai-speech provider for molecule.dev.
 *
 * Speech-to-text over AssemblyAI's REST API (v2): transcription with automatic
 * language detection, speaker diarization, word/segment timestamps and SRT/VTT
 * export, plus speech-to-English translation and a speaker-turns-only
 * `diarize()`. Uses global `fetch`; no vendor SDK.
 *
 * @example
 * ```typescript
 * import { readFile } from 'node:fs/promises'
 *
 * import { requireProvider, setProvider } from '@molecule/api-ai-speech'
 * import { provider } from '@molecule/api-ai-speech-assemblyai'
 *
 * setProvider(provider) // at startup; ASSEMBLYAI_API_KEY is read on each call
 *
 * const speech = requireProvider()
 * const audio = await readFile('meeting.m4a')
 *
 * if (speech.transcribe) {
 *   const { text, language, segments } = await speech.transcribe({
 *     audio,
 *     diarize: true,
 *     maxSpeakers: 3,
 *   })
 *   console.log(language, text)
 *   for (const turn of segments ?? []) console.log(`${turn.speaker}: ${turn.text}`)
 * }
 * ```
 *
 * @remarks
 * - **Wiring**: `setProvider(provider)` (reads env per call) or
 *   `setProvider(createProvider(config))` for explicit config. A second speech
 *   provider can run beside it as a NAMED bond (`bond('ai-speech', 'name', p)`).
 * - **Subset**: implements `transcribe`, `translate` and `diarize` only. No TTS
 *   (`synthesize`/`synthesizeSpeech`/`synthesizeStream`/`listVoices`) and no
 *   `transcribeStream` (AssemblyAI streams over a separate WebSocket API).
 *   Feature-detect per the core.
 * - **Calls are async jobs, not instant**: each call uploads the audio, creates
 *   a transcript and polls it every `pollIntervalMs` (3 s) until it completes,
 *   which takes seconds to minutes. `timeoutMs` (10 min) bounds the whole call;
 *   past it the call throws `AssemblyAIApiError` with `code: 'TIMEOUT'`. Run long
 *   audio in a background job, not in a request handler with a short timeout.
 * - **Diarization**: `diarize: true` turns on AssemblyAI `speaker_labels`.
 *   `segments` are AssemblyAI's speaker turns and `words[].speaker` is filled.
 *   AssemblyAI's letters (`"A"`, `"B"`) become `speaker_0`, `speaker_1`, … by who
 *   spoke first in the call. `maxSpeakers` is a HARD upper limit: extra voices are
 *   merged into existing labels. `diarize()` costs a full transcription because
 *   AssemblyAI has no diarize-only endpoint.
 * - **Language**: omit `language` and AssemblyAI detects it. `result.language` is
 *   ISO 639-1 (`'en_us'` becomes `'en'`). `'en-US'` is sent as `'en_us'`.
 * - **Ignored or model-limited params**: `filename` is unused (AssemblyAI detects
 *   the container). `prompt` and `temperature` only take effect on the
 *   `assemblyai-stt-3-7` model. `model` is sent as `speech_models: [model]`.
 * - **Formats**: `transcribe` handles `'srt'`/`'vtt'` through AssemblyAI's
 *   subtitle export. `translate` always returns English text. It throws a
 *   `TypeError` for `'srt'`/`'vtt'`. English audio returns its own transcript,
 *   because AssemblyAI skips same-language translation.
 * - **Empty audio** (0 bytes) returns an empty result without calling AssemblyAI.
 * - **Errors**: vendor failures throw `AssemblyAIApiError` (`status`, `code`, `body`,
 *   `transcriptId`). It is not tagged with an HTTP status, so API middleware
 *   answers 500. A missing key throws the 503 `config.notConfigured` error before
 *   any request is made.
 * - **Config**: `ASSEMBLYAI_API_KEY` (required, SERVER-side only).
 *   `ASSEMBLYAI_BASE_URL` (optional, default `https://api.assemblyai.com/v2`). For
 *   EU processing use `https://api.eu.assemblyai.com/v2`.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './constants.js'
export * from './errors.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
