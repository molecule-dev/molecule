/**
 * Tests for the request-body builder: how conversation history, attachments
 * and tool-call ids are written in Mistral's message format.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import type { ChatMessage } from '@molecule/api-ai'

import { buildChatBody, formatMessages, mintToolCallId, toMistralToolCallId } from '../messages.js'

const MISTRAL_ID = /^[a-zA-Z0-9]{9}$/

describe('toMistralToolCallId', () => {
  it('keeps an id already in Mistral’s shape', () => {
    expect(toMistralToolCallId('aB3dE6gH9')).toBe('aB3dE6gH9')
  })

  it.each([
    'call_abc123XYZdef456',
    'toolu_01A09q90qw90lq917835lq9',
    'short',
    'ten-chars!',
    'aB3dE6gH9x',
    '',
  ])('rewrites %j to nine letters and digits', (foreign) => {
    expect(toMistralToolCallId(foreign)).toMatch(MISTRAL_ID)
  })

  it('maps the same id to the same result every time, and different ids apart', () => {
    const first = toMistralToolCallId('call_abc123')
    expect(toMistralToolCallId('call_abc123')).toBe(first)
    expect(toMistralToolCallId('call_abc124')).not.toBe(first)
  })
})

describe('mintToolCallId', () => {
  it('mints distinct ids in Mistral’s shape', () => {
    const ids = new Set(Array.from({ length: 50 }, () => mintToolCallId()))
    expect(ids.size).toBe(50)
    for (const id of ids) expect(id).toMatch(MISTRAL_ID)
  })
})

describe('formatMessages', () => {
  it('passes plain string messages through, after the system prompt', () => {
    expect(
      formatMessages(
        [
          { role: 'user', content: 'Hi' },
          { role: 'assistant', content: 'Hello!' },
          { role: 'system', content: 'Be brief.' },
        ],
        'You are helpful.',
      ),
    ).toEqual([
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: 'Hello!' },
      { role: 'system', content: 'Be brief.' },
    ])
  })

  it('adds no system message for a missing or empty system prompt', () => {
    expect(formatMessages([{ role: 'user', content: 'Hi' }], undefined)).toEqual([
      { role: 'user', content: 'Hi' },
    ])
    expect(formatMessages([{ role: 'user', content: 'Hi' }], '')).toEqual([
      { role: 'user', content: 'Hi' },
    ])
  })

  it('collapses a single text block to a string and joins a system message’s blocks', () => {
    expect(
      formatMessages(
        [
          { role: 'user', content: [{ type: 'text', text: 'only text' }] },
          {
            role: 'system',
            content: [
              { type: 'text', text: 'Rule one. ' },
              { type: 'text', text: 'Rule two.' },
            ],
          },
          { role: 'user', content: [] },
        ],
        undefined,
      ),
    ).toEqual([
      { role: 'user', content: 'only text' },
      { role: 'system', content: 'Rule one. Rule two.' },
      { role: 'user', content: '' },
    ])
  })

  it('writes a tool call and its result structurally, naming the function on the result', () => {
    const history: ChatMessage[] = [
      { role: 'user', content: 'Weather in Paris?' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Let me check.' },
          { type: 'tool_use', id: 'aB3dE6gH9', name: 'get_weather', input: { city: 'Paris' } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'aB3dE6gH9', content: 'Sunny, 21°C' }],
      },
    ]

    expect(formatMessages(history, undefined)).toEqual([
      { role: 'user', content: 'Weather in Paris?' },
      {
        role: 'assistant',
        content: 'Let me check.',
        tool_calls: [
          {
            id: 'aB3dE6gH9',
            type: 'function',
            function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'aB3dE6gH9', name: 'get_weather', content: 'Sunny, 21°C' },
    ])
  })

  it('rewrites a foreign tool-call id the same way on the call and on its result', () => {
    const out = formatMessages(
      [
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'call_abc123XYZ', name: 'a', input: {} },
            { type: 'tool_use', id: 'toolu_01A09q90qw', name: 'b', input: undefined },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'call_abc123XYZ', content: 'one' },
            { type: 'tool_result', tool_use_id: 'toolu_01A09q90qw', content: 'two' },
          ],
        },
      ],
      undefined,
    )

    const calls = out[0].tool_calls as Array<{ id: string; function: { arguments: string } }>
    expect(out[0].content).toBeNull()
    expect(calls.map((call) => call.id)).toEqual([
      toMistralToolCallId('call_abc123XYZ'),
      toMistralToolCallId('toolu_01A09q90qw'),
    ])
    expect(calls[0].id).toMatch(MISTRAL_ID)
    expect(calls[0].id).not.toBe(calls[1].id)
    // A missing input is sent as an empty object, never as `undefined`.
    expect(calls[1].function.arguments).toBe('{}')
    expect(out.slice(1)).toEqual([
      { role: 'tool', tool_call_id: calls[0].id, name: 'a', content: 'one' },
      { role: 'tool', tool_call_id: calls[1].id, name: 'b', content: 'two' },
    ])
  })

  it('serializes a non-string tool result, and omits the name of an unknown call', () => {
    expect(
      formatMessages(
        [
          {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'aaaaaaaa1', content: { ok: true, rows: 3 } },
              { type: 'tool_result', tool_use_id: 'aaaaaaaa2', content: undefined },
              { type: 'tool_result', tool_use_id: 'aaaaaaaa3', content: null },
            ],
          },
        ],
        undefined,
      ),
    ).toEqual([
      { role: 'tool', tool_call_id: 'aaaaaaaa1', content: '{"ok":true,"rows":3}' },
      { role: 'tool', tool_call_id: 'aaaaaaaa2', content: '' },
      { role: 'tool', tool_call_id: 'aaaaaaaa3', content: 'null' },
    ])
  })

  it('puts an image that rides a tool result inside the tool message, not in a user message', () => {
    const out = formatMessages(
      [
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'aaaaaaaa1', content: 'first' },
            { type: 'tool_result', tool_use_id: 'aaaaaaaa2', content: 'screenshot taken' },
            { type: 'image', mediaType: 'image/png', data: 'iVBORw0' },
          ],
        },
      ],
      undefined,
    )

    expect(out).toEqual([
      { role: 'tool', tool_call_id: 'aaaaaaaa1', content: 'first' },
      {
        role: 'tool',
        tool_call_id: 'aaaaaaaa2',
        content: [
          { type: 'text', text: 'screenshot taken' },
          { type: 'image_url', image_url: 'data:image/png;base64,iVBORw0' },
        ],
      },
    ])
  })

  it('maps attachments to Mistral content chunks', () => {
    expect(
      formatMessages(
        [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Look at these.' },
              { type: 'image', mediaType: 'image/jpeg', data: 'AAAA' },
              {
                type: 'document',
                mediaType: 'application/pdf',
                data: 'JVBERi0',
                filename: 'q3.pdf',
              },
              { type: 'document', mediaType: 'application/pdf', data: 'JVBERi1' },
              { type: 'audio', mediaType: 'audio/mpeg', data: 'SUQz' },
            ],
          },
        ],
        undefined,
      ),
    ).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Look at these.' },
          { type: 'image_url', image_url: 'data:image/jpeg;base64,AAAA' },
          {
            type: 'document_url',
            document_url: 'data:application/pdf;base64,JVBERi0',
            document_name: 'q3.pdf',
          },
          { type: 'document_url', document_url: 'data:application/pdf;base64,JVBERi1' },
          { type: 'input_audio', input_audio: 'SUQz' },
        ],
      },
    ])
  })

  it('replaces attachments Mistral has no content type for with a text note', () => {
    expect(
      formatMessages(
        [
          {
            role: 'user',
            content: [
              { type: 'video', mediaType: 'video/mp4', data: 'AAAA' },
              { type: 'document', mediaType: 'text/csv', data: 'YSxi' },
            ],
          },
        ],
        undefined,
      ),
    ).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: '[Video attachment (video/mp4) — not supported by this provider]',
          },
          {
            type: 'text',
            text: '[Document attachment (text/csv) — not supported by this provider]',
          },
        ],
      },
    ])
  })
})

describe('buildChatBody', () => {
  it('writes only the fields the call asks for', () => {
    expect(
      buildChatBody(
        { messages: [{ role: 'user', content: 'Hi' }] },
        'mistral-small-latest',
        256,
        true,
      ),
    ).toEqual({
      model: 'mistral-small-latest',
      messages: [{ role: 'user', content: 'Hi' }],
      max_tokens: 256,
      stream: true,
    })
  })
})
