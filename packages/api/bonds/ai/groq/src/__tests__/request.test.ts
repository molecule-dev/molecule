/**
 * Tests for the Groq chat request builder.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { AITool, ChatMessage, ChatParams } from '@molecule/api-ai'

import type { ChatBodyOptions } from '../request.js'
import { buildChatBody, shouldStream } from '../request.js'

/** The resolved values the provider passes unless a test overrides one. */
const options: ChatBodyOptions = {
  model: 'openai/gpt-oss-120b',
  maxTokens: 4096,
  temperature: undefined,
  stream: false,
}

/** A tool definition the tests send. */
const weatherTool: AITool = {
  name: 'get_weather',
  description: 'Get the weather for a city',
  parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  execute: async () => ({ temperature: 20 }),
}

/**
 * The `messages` array built for a conversation.
 *
 * @param messages - The conversation.
 * @param system - The system prompt.
 * @returns The wire messages.
 */
const messagesFor = (messages: ChatMessage[], system?: string): unknown =>
  buildChatBody({ messages, system }, options).messages

beforeEach(() => {
  vi.resetAllMocks()
})

describe('shouldStream', () => {
  const messages: ChatMessage[] = [{ role: 'user', content: 'hi' }]

  it('streams by default', () => {
    expect(shouldStream({ messages })).toBe(true)
  })

  it('follows an explicit stream flag', () => {
    expect(shouldStream({ messages, stream: false })).toBe(false)
    expect(shouldStream({ messages, stream: true })).toBe(true)
  })

  it('keeps streaming in JSON object mode', () => {
    expect(
      shouldStream({ messages, extraBody: { response_format: { type: 'json_object' } } }),
    ).toBe(true)
  })

  it('does not stream Structured Outputs unless the caller asked for a stream', () => {
    const extraBody = { response_format: { type: 'json_schema', json_schema: { name: 'x' } } }
    expect(shouldStream({ messages, extraBody })).toBe(false)
    expect(shouldStream({ messages, extraBody, stream: true })).toBe(true)
  })

  it('ignores a response_format that is not an object', () => {
    expect(shouldStream({ messages, extraBody: { response_format: 'json_schema' } })).toBe(true)
  })
})

describe('buildChatBody', () => {
  it('builds the minimal non-streaming body', () => {
    const body = buildChatBody({ messages: [{ role: 'user', content: 'Hello' }] }, options)

    expect(body).toEqual({
      model: 'openai/gpt-oss-120b',
      messages: [{ role: 'user', content: 'Hello' }],
      max_completion_tokens: 4096,
      stream: false,
    })
  })

  it('asks for usage on the final chunk when streaming', () => {
    const body = buildChatBody(
      { messages: [{ role: 'user', content: 'Hello' }] },
      { ...options, stream: true },
    )

    expect(body.stream).toBe(true)
    expect(body.stream_options).toEqual({ include_usage: true })
  })

  it('sends the temperature only when one applies', () => {
    const params: ChatParams = { messages: [{ role: 'user', content: 'x' }] }
    expect(buildChatBody(params, options)).not.toHaveProperty('temperature')
    expect(buildChatBody(params, { ...options, temperature: 0 }).temperature).toBe(0)
    expect(buildChatBody(params, { ...options, temperature: 0.7 }).temperature).toBe(0.7)
  })

  it('sends endUserId as `user` and leaves it out otherwise', () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'x' }]
    expect(buildChatBody({ messages, endUserId: 'u_hash' }, options).user).toBe('u_hash')
    expect(buildChatBody({ messages }, options)).not.toHaveProperty('user')
  })

  it('maps thinking.effort to reasoning_effort and ignores a bare budget', () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'x' }]
    const withEffort = buildChatBody(
      { messages, thinking: { type: 'enabled', budgetTokens: 1024, effort: 'high' } },
      options,
    )
    const withBudget = buildChatBody(
      { messages, thinking: { type: 'enabled', budgetTokens: 1024 } },
      options,
    )

    expect(withEffort.reasoning_effort).toBe('high')
    expect(withBudget).not.toHaveProperty('reasoning_effort')
  })

  it('sends at most 4 stop sequences and none for an empty list', () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'x' }]
    expect(buildChatBody({ messages, stop: ['a', 'b', 'c', 'd', 'e'] }, options).stop).toEqual([
      'a',
      'b',
      'c',
      'd',
    ])
    expect(buildChatBody({ messages, stop: [] }, options)).not.toHaveProperty('stop')
  })

  describe('tools', () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'Weather in Paris?' }]

    it('formats tools as function tools, without the execute callback', () => {
      const body = buildChatBody({ messages, tools: [weatherTool] }, options)

      expect(body.tools).toEqual([
        {
          type: 'function',
          function: {
            name: 'get_weather',
            description: 'Get the weather for a city',
            parameters: weatherTool.parameters,
          },
        },
      ])
      expect(body).not.toHaveProperty('tool_choice')
    })

    it("maps toolChoice 'required'", () => {
      const body = buildChatBody(
        { messages, tools: [weatherTool], toolChoice: 'required' },
        options,
      )
      expect(body.tool_choice).toBe('required')
    })

    it('maps a specific tool choice to a forced function', () => {
      const body = buildChatBody(
        { messages, tools: [weatherTool], toolChoice: { type: 'tool', name: 'get_weather' } },
        options,
      )
      expect(body.tool_choice).toEqual({ type: 'function', function: { name: 'get_weather' } })
    })

    it("leaves tool_choice out for 'auto', Groq's default", () => {
      const body = buildChatBody({ messages, tools: [weatherTool], toolChoice: 'auto' }, options)
      expect(body).not.toHaveProperty('tool_choice')
    })

    it('sends neither tools nor tool_choice without tools', () => {
      const body = buildChatBody({ messages, tools: [], toolChoice: 'required' }, options)
      expect(body).not.toHaveProperty('tools')
      expect(body).not.toHaveProperty('tool_choice')
    })
  })

  describe('extraBody', () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'x' }]

    it('passes provider-native params through, JSON mode included', () => {
      const body = buildChatBody(
        { messages, extraBody: { response_format: { type: 'json_object' }, top_p: 0.9, seed: 7 } },
        options,
      )

      expect(body.response_format).toEqual({ type: 'json_object' })
      expect(body.top_p).toBe(0.9)
      expect(body.seed).toBe(7)
    })

    it('never lets it override the structural fields', () => {
      const body = buildChatBody(
        {
          messages,
          tools: [weatherTool],
          extraBody: {
            model: 'evil',
            messages: [],
            max_completion_tokens: 1,
            stream: true,
            tools: [],
          },
        },
        options,
      )

      expect(body.model).toBe('openai/gpt-oss-120b')
      expect(body.messages).toEqual([{ role: 'user', content: 'x' }])
      expect(body.max_completion_tokens).toBe(4096)
      expect(body.stream).toBe(false)
      expect(body.tools).toHaveLength(1)
    })

    it('drops stream_options from a request that does not stream', () => {
      const body = buildChatBody(
        { messages, extraBody: { stream_options: { include_usage: true } } },
        options,
      )
      expect(body).not.toHaveProperty('stream_options')
    })

    it('lets the typed fields win over the same key in extraBody', () => {
      const body = buildChatBody(
        {
          messages,
          endUserId: 'u_hash',
          thinking: { type: 'enabled', budgetTokens: 0, effort: 'low' },
          extraBody: { user: 'other', reasoning_effort: 'high', temperature: 2 },
        },
        { ...options, temperature: 0.2 },
      )

      expect(body.user).toBe('u_hash')
      expect(body.reasoning_effort).toBe('low')
      expect(body.temperature).toBe(0.2)
    })
  })

  describe('messages', () => {
    it('puts the system prompt first', () => {
      expect(messagesFor([{ role: 'user', content: 'Hi' }], 'Be brief.')).toEqual([
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Hi' },
      ])
    })

    it('keeps string content for every role', () => {
      expect(
        messagesFor([
          { role: 'system', content: 'Rules' },
          { role: 'user', content: 'Hi' },
          { role: 'assistant', content: 'Hello' },
        ]),
      ).toEqual([
        { role: 'system', content: 'Rules' },
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: 'Hello' },
      ])
    })

    it('joins the text blocks of a system message', () => {
      expect(
        messagesFor([
          {
            role: 'system',
            content: [
              { type: 'text', text: 'Rule one.' },
              { type: 'text', text: 'Rule two.' },
            ],
          },
        ]),
      ).toEqual([{ role: 'system', content: 'Rule one.\n\nRule two.' }])
    })

    it('sends a single text block of a user message as a string', () => {
      expect(messagesFor([{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }])).toEqual([
        { role: 'user', content: 'Hi' },
      ])
    })

    it('sends an empty string for a user message with no blocks', () => {
      expect(messagesFor([{ role: 'user', content: [] }])).toEqual([{ role: 'user', content: '' }])
    })

    it('sends images as base64 data URLs and other attachments as placeholders', () => {
      expect(
        messagesFor([
          {
            role: 'user',
            content: [
              { type: 'text', text: 'What is this?' },
              { type: 'image', mediaType: 'image/png', data: 'AAAA' },
              { type: 'document', mediaType: 'application/pdf', data: 'BBBB', filename: 'a.pdf' },
              { type: 'audio', mediaType: 'audio/mpeg', data: 'CCCC' },
              { type: 'video', mediaType: 'video/mp4', data: 'DDDD' },
            ],
          },
        ]),
      ).toEqual([
        {
          role: 'user',
          content: [
            { type: 'text', text: 'What is this?' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
            {
              type: 'text',
              text: '[Document attachment (application/pdf) — not supported by this provider]',
            },
            {
              type: 'text',
              text: '[Audio attachment (audio/mpeg) — not supported by this provider]',
            },
            {
              type: 'text',
              text: '[Video attachment (video/mp4) — not supported by this provider]',
            },
          ],
        },
      ])
    })

    it('flattens assistant blocks to one string, since Groq takes text only there', () => {
      expect(
        messagesFor([
          {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Here is the chart.' },
              { type: 'image', mediaType: 'image/png', data: 'AAAA' },
            ],
          },
        ]),
      ).toEqual([
        { role: 'assistant', content: 'Here is the chart.\n\n[Image attachment (image/png)]' },
      ])
    })

    it('serializes tool calls and tool results structurally', () => {
      expect(
        messagesFor([
          { role: 'user', content: 'Weather in Paris?' },
          {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Checking.' },
              { type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: 'Paris' } },
            ],
          },
          {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'call_1', content: { temperature: 20 } }],
          },
        ]),
      ).toEqual([
        { role: 'user', content: 'Weather in Paris?' },
        {
          role: 'assistant',
          content: 'Checking.',
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'call_1', content: '{"temperature":20}' },
      ])
    })

    it('sends null content for an assistant turn that only called tools', () => {
      expect(
        messagesFor([
          {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'call_1', name: 'now', input: undefined }],
          },
        ]),
      ).toEqual([
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'call_1', type: 'function', function: { name: 'now', arguments: '{}' } },
          ],
        },
      ])
    })

    it('keeps string tool results as they are and never sends undefined content', () => {
      expect(
        messagesFor([
          {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'call_1', content: 'sunny' },
              { type: 'tool_result', tool_use_id: 'call_2', content: undefined },
            ],
          },
        ]),
      ).toEqual([
        { role: 'tool', tool_call_id: 'call_1', content: 'sunny' },
        { role: 'tool', tool_call_id: 'call_2', content: '""' },
      ])
    })

    it('keeps the other parts of a tool-result message as a following user message', () => {
      expect(
        messagesFor([
          {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'call_1', content: 'screenshot taken' },
              { type: 'image', mediaType: 'image/png', data: 'AAAA' },
            ],
          },
        ]),
      ).toEqual([
        { role: 'tool', tool_call_id: 'call_1', content: 'screenshot taken' },
        {
          role: 'user',
          content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }],
        },
      ])
    })

    it('replays reasoning on assistant messages only', () => {
      expect(
        messagesFor([
          { role: 'user', content: 'Hi', reasoning: 'not replayed' },
          { role: 'assistant', content: 'Hello', reasoning: 'The user greeted me.' },
          {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'call_1', name: 'now', input: {} }],
            reasoning: 'I need the time.',
          },
          {
            role: 'assistant',
            content: [{ type: 'text', text: 'Done.' }],
            reasoning: 'Wrap up.',
          },
        ]),
      ).toEqual([
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: 'Hello', reasoning: 'The user greeted me.' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'call_1', type: 'function', function: { name: 'now', arguments: '{}' } },
          ],
          reasoning: 'I need the time.',
        },
        { role: 'assistant', content: 'Done.', reasoning: 'Wrap up.' },
      ])
    })
  })
})
