/**
 * Deepgram ai-speech provider for molecule.dev.
 *
 * Nova speech-to-text with word timings, utterance segments, speaker
 * diarization and SRT/WebVTT captions, plus Aura text-to-speech and the Aura
 * voice catalog — over Deepgram's REST API with global `fetch` (no SDK).
 *
 * @example
 * ```typescript
 * import { readFile } from 'node:fs/promises'
 *
 * import { requireProvider, setProvider } from '@molecule/api-ai-speech'
 * import { provider } from '@molecule/api-ai-speech-deepgram'
 *
 * setProvider(provider) // at startup — reads DEEPGRAM_API_KEY on each call
 *
 * const speech = requireProvider()
 *
 * // TTS — Deepgram voices are model ids; list them with speech.listVoices().
 * if (speech.synthesize) {
 *   const { audio, contentType } = await speech.synthesize({
 *     input: 'Your order shipped!',
 *     voice: 'aura-2-thalia-en',
 *   })
 *   // respond with the raw bytes + contentType, or persist via the uploads bond
 * }
 *
 * // STT with speaker labels on words[].speaker / segments[].speaker.
 * if (speech.transcribe) {
 *   const { text, segments } = await speech.transcribe({
 *     audio: await readFile('meeting.m4a'),
 *     diarize: true,
 *   })
 * }
 * ```
 *
 * @remarks
 * - **Wiring**: `setProvider(provider)` (or `bond('ai-speech', provider)`), or
 *   `setProvider(createProvider(config))` for explicit config. Nothing is read at
 *   import: `DEEPGRAM_API_KEY` (required, server-side only) and `DEEPGRAM_BASE_URL`
 *   (optional) are read on every call. `DEEPGRAM_BASE_URL` replaces the whole
 *   `https://api.deepgram.com/v1` prefix, so keep the `/v1` (EU:
 *   `https://api.eu.deepgram.com/v1`).
 * - **Subset**: implements `synthesize`, `transcribe`, `diarize` and `listVoices`.
 *   No `translate` (Deepgram has no speech translation), no `synthesizeSpeech`,
 *   `synthesizeStream` or `transcribeStream` — feature-detect per the core.
 * - **Voices are models.** `synthesize({ voice })` takes a full Aura model id
 *   (`aura-2-thalia-en`, the `voiceId` from `listVoices()`); a bare name like
 *   `thalia` is not a valid model id. `voice` wins over `model` when both are set.
 *   One request takes at most 2,000 characters (longer text fails with HTTP 413 —
 *   split at sentence boundaries); `speed` must be 0.7–1.5; `instructions` is ignored.
 * - **Language**: with no `language`, the bond sends `detect_language=true` and
 *   returns the detected code (Deepgram otherwise assumes English). Pass
 *   `language: 'multi'` for code-switching audio on Nova-3.
 * - **`prompt` is a list of terms**, not free text: it is split on commas, semicolons
 *   and new lines and sent as Deepgram key terms (`keyterm` on Nova-3, `keywords` on
 *   older models). `temperature`, `maxSpeakers` and `filename` are ignored —
 *   Deepgram detects the audio container from the bytes.
 * - **Result shape**: the default `verbose_json` returns `words` (punctuated) and
 *   `segments` (Deepgram utterances), as does `json` with `diarize: true`;
 *   `timestampGranularity` narrows that. `srt` /
 *   `vtt` return caption text built from the utterances; `text` returns `{ text }`.
 *   Zero bytes of audio return an empty transcript without a request.
 * - **Diarization** uses `diarize_model=latest`; labels are renumbered `speaker_0`,
 *   `speaker_1`, … by who speaks first in that call. `diarize()` throws a
 *   `DeepgramApiError` with code `NO_SPEAKER_LABELS` when the deployment returned
 *   words without labels (a self-hosted install with no matching diarizer).
 * - **Errors**: vendor failures throw `DeepgramApiError` (`status`, `code`, `body`,
 *   `requestId`; `status` 0 means no response arrived) and are reported via
 *   `trackBondFailure`. It carries no `statusCode`, so API middleware answers 500.
 *   429 / 502 / 503 / 504 responses are retried (`maxRetries`, default 2; honoring
 *   `Retry-After`).
 *
 * @module
 */

export * from './browser-guard.js'
export * from './constants.js'
export * from './errors.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
