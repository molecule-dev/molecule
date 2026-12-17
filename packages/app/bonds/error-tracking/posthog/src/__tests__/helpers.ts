import { vi } from 'vitest'

import type { PostHogExceptionEvent } from '../types.js'

export const API_KEY = 'phc_testProjectKey123'
export const ENDPOINT = 'https://us.i.posthog.com/capture/?compression=base64'

/** The decoded request body: the event plus the project API key. */
export type SentBody = PostHogExceptionEvent & { api_key: string }

/** Decode a base64 capture body back into its JSON. */
export const decodeBody = (body: string): SentBody =>
  JSON.parse(Buffer.from(body, 'base64').toString('utf8')) as SentBody

/** A `fetch` stub that answers every request with the given status and headers. */
export const stubFetch = (
  status = 200,
  headers: Record<string, string> = {},
): ReturnType<typeof vi.fn<(input: string, init: RequestInit) => Promise<Response>>> => {
  const fetchMock = vi.fn(
    async (_input: string, _init: RequestInit) => new Response('{"status":1}', { status, headers }),
  )
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

/** The decoded body of the n-th fetch call. */
export const sentBody = (fetchMock: ReturnType<typeof stubFetch>, index = 0): SentBody => {
  const init = fetchMock.mock.calls[index]?.[1]
  if (!init || typeof init.body !== 'string') throw new Error(`no fetch call #${index}`)
  return decodeBody(init.body)
}
