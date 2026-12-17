import { describe, expect, it } from 'vitest'

import { serializeEnvelope } from '../envelope.js'
import type { SentryEvent } from '../types.js'
import { parseEnvelope } from './helpers.js'

const event: SentryEvent = {
  event_id: 'a'.repeat(32),
  timestamp: 1_734_451_200,
  platform: 'javascript',
  level: 'error',
  sdk: { name: 'molecule.javascript.app-error-tracking-sentry', version: '1.0.0' },
  message: 'multi\nline "quoted" message',
  extra: { emoji: '\u{1F600}' },
}

describe('serializeEnvelope', () => {
  it('writes envelope header, event item header and payload on three lines', () => {
    const body = serializeEnvelope(event, new Date('2026-12-17T10:00:00.000Z'))
    const lines = body.split('\n')
    expect(lines).toHaveLength(3)

    const parsed = parseEnvelope(body)
    expect(parsed.header).toEqual({
      event_id: event.event_id,
      sent_at: '2026-12-17T10:00:00.000Z',
      sdk: event.sdk,
    })
    expect(parsed.itemHeader).toEqual({ type: 'event' })
    expect(parsed.event).toEqual(event)
  })

  it('escapes newlines inside payload strings so the line framing holds', () => {
    const body = serializeEnvelope(event)
    expect(body.split('\n')[2]).toContain('multi\\nline')
  })

  it('defaults sent_at to the current time', () => {
    const before = Date.now()
    const { header } = parseEnvelope(serializeEnvelope(event))
    const sentAt = Date.parse(header.sent_at)
    expect(sentAt).toBeGreaterThanOrEqual(before - 1)
    expect(sentAt).toBeLessThanOrEqual(Date.now() + 1)
  })
})
