import { vi } from 'vitest'

import type { SentryEvent } from '../types.js'

export const DSN = 'https://abc123def456@o42.ingest.sentry.io/4505'
export const ENDPOINT =
  'https://o42.ingest.sentry.io/api/4505/envelope/?sentry_key=abc123def456&sentry_version=7'

/** Add a legacy `:secret` part to a DSN (built at runtime so no credential URL sits in source). */
export const withSecret = (dsn: string): string => dsn.replace('@', ':shh@')

export interface ParsedEnvelope {
  header: { event_id: string; sent_at: string; sdk: { name: string; version: string } }
  itemHeader: { type: string }
  event: SentryEvent
}

/** Split an envelope body into its three JSON lines. */
export const parseEnvelope = (body: string): ParsedEnvelope => {
  const lines = body.split('\n')
  if (lines.length !== 3) throw new Error(`expected 3 envelope lines, got ${lines.length}`)
  return {
    header: JSON.parse(lines[0]) as ParsedEnvelope['header'],
    itemHeader: JSON.parse(lines[1]) as ParsedEnvelope['itemHeader'],
    event: JSON.parse(lines[2]) as SentryEvent,
  }
}

/** A `fetch` stub that answers every request with the given status and headers. */
export const stubFetch = (
  status = 200,
  headers: Record<string, string> = {},
): ReturnType<typeof vi.fn<(input: string, init: RequestInit) => Promise<Response>>> => {
  const fetchMock = vi.fn(
    async (_input: string, _init: RequestInit) => new Response('{}', { status, headers }),
  )
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

/** The parsed envelope of the n-th fetch call. */
export const sentEnvelope = (
  fetchMock: ReturnType<typeof stubFetch>,
  index = 0,
): ParsedEnvelope => {
  const init = fetchMock.mock.calls[index]?.[1]
  if (!init || typeof init.body !== 'string') throw new Error(`no fetch call #${index}`)
  return parseEnvelope(init.body)
}
