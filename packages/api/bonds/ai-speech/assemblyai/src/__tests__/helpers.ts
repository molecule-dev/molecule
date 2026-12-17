/**
 * Shared test helpers: a typed `fetch` mock, response builders, request
 * readers, and AssemblyAI transcript fixtures. No network calls.
 *
 * @module
 */

import { vi } from 'vitest'

/** The `fetch` mock every test stubs in with `vi.stubGlobal('fetch', mockFetch)`. */
export const mockFetch =
  vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

/** The `upload_url` the mocked `POST /upload` returns. */
export const UPLOAD_URL = 'https://cdn.assemblyai.com/upload/f6b2c0de'

/** The transcript id the fixtures use. */
export const TRANSCRIPT_ID = 'tr_5551d2a8'

/** Eight bytes of a WAV header — enough to be non-empty audio. */
export const SAMPLE_AUDIO = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00])

/**
 * Builds a JSON `Response` the way AssemblyAI answers.
 *
 * @param status - HTTP status.
 * @param body - JSON body.
 * @param headers - Extra headers.
 * @returns The response.
 */
export const json = (
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })

/**
 * Builds a plain-text `Response`.
 *
 * @param status - HTTP status.
 * @param body - Text body.
 * @param headers - Extra headers.
 * @returns The response.
 */
export const text = (
  status: number,
  body: string,
  headers: Record<string, string> = {},
): Response => new Response(body, { status, headers: { 'Content-Type': 'text/plain', ...headers } })

/** One request the code under test sent through `fetch`. */
export interface SentRequest {
  /** Request URL. */
  url: string
  /** HTTP method. */
  method: string | undefined
  /** Request headers. */
  headers: Headers
  /** The raw `RequestInit`. */
  init: RequestInit
}

/**
 * Reads the `index`-th request sent through the fetch mock.
 *
 * @param index - Zero-based call index.
 * @returns The request.
 */
export function sent(index: number): SentRequest {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch call ${index} was not made`)
  const [input, init = {}] = call
  return { url: String(input), method: init.method, headers: new Headers(init.headers), init }
}

/**
 * Parses the JSON body of the `index`-th request.
 *
 * @param index - Zero-based call index.
 * @returns The parsed body.
 */
export function sentJson(index: number): Record<string, unknown> {
  const { body } = sent(index).init
  if (typeof body !== 'string') throw new Error(`fetch call ${index} had no JSON body`)
  return JSON.parse(body) as Record<string, unknown>
}

/**
 * A completed AssemblyAI transcript (times in ms, as AssemblyAI sends them).
 *
 * @param overrides - Fields to replace.
 * @returns The transcript body.
 */
export function completedTranscript(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: TRANSCRIPT_ID,
    status: 'completed',
    text: 'Good morning everyone. Thanks for joining.',
    language_code: 'en_us',
    audio_duration: 3.2,
    words: [
      { text: 'Good', start: 0, end: 300, confidence: 0.98, speaker: null },
      { text: 'morning', start: 300, end: 700, confidence: 0.97, speaker: null },
      { text: 'Thanks', start: 1500, end: 1900, confidence: 0.99, speaker: null },
    ],
    utterances: null,
    error: null,
    ...overrides,
  }
}

/** Diarized words: speaker `B` talks first, then `A`. */
export const DIARIZED_WORDS = [
  { text: 'Good', start: 0, end: 300, confidence: 0.98, speaker: 'B' },
  { text: 'morning', start: 300, end: 700, confidence: 0.97, speaker: 'B' },
  { text: 'Thanks', start: 1500, end: 1900, confidence: 0.99, speaker: 'A' },
]

/** Diarized utterances matching {@link DIARIZED_WORDS}. */
export const DIARIZED_UTTERANCES = [
  {
    speaker: 'B',
    text: 'Good morning everyone.',
    start: 0,
    end: 1200,
    confidence: 0.97,
    words: [],
  },
  {
    speaker: 'A',
    text: 'Thanks for joining.',
    start: 1500,
    end: 2800,
    confidence: 0.98,
    words: [],
  },
  { speaker: 'B', text: 'Let us begin.', start: 3000, end: 3200, confidence: 0.96, words: [] },
]

/**
 * Queues the three responses of a job that completes on its first poll:
 * upload, create (`queued`), poll (the given transcript).
 *
 * @param transcript - The transcript the poll returns.
 */
export function queueJob(transcript: Record<string, unknown> = completedTranscript()): void {
  mockFetch
    .mockResolvedValueOnce(json(200, { upload_url: UPLOAD_URL }))
    .mockResolvedValueOnce(json(200, { id: TRANSCRIPT_ID, status: 'queued' }))
    .mockResolvedValueOnce(json(200, transcript))
}
