/**
 * Shared fixtures for the Deepgram speech tests: a typed `fetch` mock,
 * Deepgram-shaped responses, and request inspection.
 *
 * @module
 */

import { vi } from 'vitest'

/** The `fetch` mock every test stubs in as the global. */
export const mockFetch =
  vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

/** The request a test inspects. */
export interface RecordedRequest {
  /** The full request URL. */
  url: URL
  /** The fetch options. */
  init: RequestInit
  /** The request headers. */
  headers: Headers
}

/**
 * Reads one request the provider made.
 *
 * @param index - Zero-based call index (defaults to the first call).
 * @returns The URL, options and headers of that call.
 */
export function requestAt(index = 0): RecordedRequest {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch call ${index} was not made`)
  const [input, init = {}] = call
  return { url: new URL(String(input)), init, headers: new Headers(init.headers) }
}

/**
 * Builds a JSON response.
 *
 * @param status - HTTP status.
 * @param body - JSON body.
 * @param headers - Extra headers.
 * @returns The response.
 */
export const jsonResponse = (
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })

/**
 * Builds a binary audio response the way `/speak` answers.
 *
 * @param bytes - Audio bytes.
 * @param contentType - The Content-Type header, or `null` for none.
 * @returns The response.
 */
export const audioResponse = (
  bytes: number[],
  contentType: string | null = 'audio/mpeg',
): Response =>
  new Response(new Uint8Array(bytes), {
    status: 200,
    headers: contentType ? { 'Content-Type': contentType } : {},
  })

/** One word of a `/listen` response. */
export interface WordFixture {
  /** Raw word. */
  word: string
  /** Punctuated word (smart formatting). */
  punctuated_word?: string
  /** Start time in seconds. */
  start: number | string
  /** End time in seconds. */
  end: number | string
  /** Raw speaker number. */
  speaker?: number
}

/** One utterance of a `/listen` response. */
export interface UtteranceFixture {
  /** Start time in seconds. */
  start: number
  /** End time in seconds. */
  end: number
  /** Utterance text. */
  transcript: string
  /** Raw speaker number. */
  speaker?: number
}

/**
 * Builds a `/listen` response body.
 *
 * @param options - Transcript parts.
 * @param options.transcript - Full transcript.
 * @param options.words - Word timings.
 * @param options.utterances - Utterances, when requested.
 * @param options.detectedLanguage - Detected language, when detection ran.
 * @param options.duration - Audio duration in seconds.
 * @returns The response body.
 */
export const listenBody = (options: {
  transcript: string
  words?: WordFixture[]
  utterances?: UtteranceFixture[]
  detectedLanguage?: string
  duration?: number
}): Record<string, unknown> => ({
  metadata: {
    request_id: '7a0c1f4e-0000-4000-8000-000000000001',
    sha256: 'abc',
    created: '2026-12-17T00:00:00.000Z',
    duration: options.duration ?? 3.5,
    channels: 1,
    models: ['nova-3'],
    model_info: {},
  },
  results: {
    channels: [
      {
        ...(options.detectedLanguage ? { detected_language: options.detectedLanguage } : {}),
        alternatives: [
          { transcript: options.transcript, confidence: 0.99, words: options.words ?? [] },
        ],
      },
    ],
    ...(options.utterances ? { utterances: options.utterances } : {}),
  },
})

/** A two-speaker conversation where the speaker Deepgram numbers `1` talks first. */
export const conversation = {
  transcript: 'Hello there. Hi!',
  words: [
    { word: 'hello', punctuated_word: 'Hello', start: 0.08, end: 0.4, speaker: 1 },
    { word: 'there', punctuated_word: 'there.', start: 0.42, end: 0.9, speaker: 1 },
    { word: 'hi', punctuated_word: 'Hi!', start: 1.5, end: 1.8, speaker: 0 },
  ],
  utterances: [
    { start: 0.08, end: 0.9, transcript: 'Hello there.', speaker: 1 },
    { start: 1.5, end: 1.8, transcript: 'Hi!', speaker: 0 },
  ],
  detectedLanguage: 'en',
  duration: 2,
} satisfies Parameters<typeof listenBody>[0]

/** Sample audio bytes (a RIFF header prefix). */
export const sampleAudio = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00])
