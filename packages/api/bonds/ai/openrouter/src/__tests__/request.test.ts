/**
 * Tests for the `/chat/completions` request body builder.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import type { AITool, ChatParams } from '@molecule/api-ai'

import { buildChatBody, formatContentPart, formatMessages, MAX_STOP_SEQUENCES } from '../request.js'

const BASE = { model: 'openai/gpt-4o-mini', maxTokens: 1024, stream: true }

const user = (
  content: ChatParams['messages'][number]['content'],
): ChatParams['messages'][number] => ({
  role: 'user',
  content,
})

const weatherTool: AITool = {
  name: 'get_weather',
  description: 'Look up the weather',
  parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  execute: async () => ({ temperature: 20 }),
}

describe('buildChatBody', () => {
  it('builds the minimal body with usage accounting and nothing optional', () => {
    const body = buildChatBody({ messages: [user('Hi')] }, BASE)
    expect(body).toEqual({
      model: 'openai/gpt-4o-mini',
      messages: [{ role: 'user', content: 'Hi' }],
      max_tokens: 1024,
      usage: { include: true },
      stream: true,
    })
  })

  it('sends stream: false for a non-streaming request', () => {
    expect(buildChatBody({ messages: [user('Hi')] }, { ...BASE, stream: false }).stream).toBe(false)
  })

  it('sends the temperature when set, including 0', () => {
    expect(buildChatBody({ messages: [] }, { ...BASE, temperature: 0 }).temperature).toBe(0)
    expect(buildChatBody({ messages: [] }, BASE)).not.toHaveProperty('temperature')
  })

  it('sends endUserId as OpenRouter user', () => {
    expect(buildChatBody({ messages: [], endUserId: 'u_hash' }, BASE).user).toBe('u_hash')
  })

  it(`sends at most ${MAX_STOP_SEQUENCES} stop sequences`, () => {
    const body = buildChatBody({ messages: [], stop: ['a', 'b', 'c', 'd', 'e', 'f'] }, BASE)
    expect(body.stop).toEqual(['a', 'b', 'c', 'd'])
    expect(buildChatBody({ messages: [], stop: [] }, BASE)).not.toHaveProperty('stop')
  })

  it('merges extraBody tunables but lets structural fields win', () => {
    const body = buildChatBody(
      {
        messages: [user('Hi')],
        extraBody: {
          top_k: 40,
          transforms: ['middle-out'],
          model: 'evil/model',
          messages: [],
          max_tokens: 1,
          stream: false,
          usage: { include: false },
        },
      },
      BASE,
    )
    expect(body).toMatchObject({
      top_k: 40,
      transforms: ['middle-out'],
      model: 'openai/gpt-4o-mini',
      messages: [{ role: 'user', content: 'Hi' }],
      max_tokens: 1024,
      stream: true,
      usage: { include: true },
    })
  })

  it('sends fallback models as `models`, requested model first, deduplicated', () => {
    const body = buildChatBody(
      { messages: [] },
      { ...BASE, fallbackModels: ['openai/gpt-4o-mini', 'mistralai/mistral-small', ''] },
    )
    expect(body.models).toEqual(['openai/gpt-4o-mini', 'mistralai/mistral-small'])
    expect(
      buildChatBody({ messages: [] }, { ...BASE, fallbackModels: ['openai/gpt-4o-mini'] }),
    ).not.toHaveProperty('models')
  })

  it('sends provider preferences, which a request extraBody may replace', () => {
    const preferences = {
      order: ['openai'],
      allow_fallbacks: false,
      data_collection: 'deny' as const,
    }
    expect(
      buildChatBody({ messages: [] }, { ...BASE, providerPreferences: preferences }).provider,
    ).toEqual(preferences)
    const replaced = buildChatBody(
      { messages: [], extraBody: { provider: { sort: 'price' }, models: ['a/b'] } },
      { ...BASE, providerPreferences: preferences, fallbackModels: ['x/y'] },
    )
    expect(replaced.provider).toEqual({ sort: 'price' })
    expect(replaced.models).toEqual(['a/b'])
  })

  describe('reasoning', () => {
    it('sends thinking.effort as reasoning.effort', () => {
      const body = buildChatBody(
        { messages: [], thinking: { type: 'enabled', budgetTokens: 2048, effort: 'high' } },
        BASE,
      )
      expect(body.reasoning).toEqual({ effort: 'high' })
    })

    it('sends a budget as reasoning.max_tokens when there is no effort', () => {
      const body = buildChatBody(
        { messages: [], thinking: { type: 'enabled', budgetTokens: 2048 } },
        BASE,
      )
      expect(body.reasoning).toEqual({ max_tokens: 2048 })
    })

    it('enables default reasoning for a zero budget', () => {
      const body = buildChatBody(
        { messages: [], thinking: { type: 'enabled', budgetTokens: 0 } },
        BASE,
      )
      expect(body.reasoning).toEqual({ enabled: true })
    })

    it('merges into extraBody.reasoning, dropping the key OpenRouter forbids beside it', () => {
      const body = buildChatBody(
        {
          messages: [],
          thinking: { type: 'enabled', budgetTokens: 0, effort: 'low' },
          extraBody: { reasoning: { exclude: true, max_tokens: 500 } },
        },
        BASE,
      )
      expect(body.reasoning).toEqual({ exclude: true, effort: 'low' })
    })

    it('leaves extraBody.reasoning untouched when thinking is not requested', () => {
      const body = buildChatBody(
        { messages: [], extraBody: { reasoning: { effort: 'minimal' } } },
        BASE,
      )
      expect(body.reasoning).toEqual({ effort: 'minimal' })
    })
  })

  describe('tools', () => {
    it('formats function tools and leaves tool_choice to the model by default', () => {
      const body = buildChatBody({ messages: [], tools: [weatherTool], toolChoice: 'auto' }, BASE)
      expect(body.tools).toEqual([
        {
          type: 'function',
          function: {
            name: 'get_weather',
            description: 'Look up the weather',
            parameters: weatherTool.parameters,
          },
        },
      ])
      expect(body).not.toHaveProperty('tool_choice')
    })

    it('forces any tool or one named tool', () => {
      expect(
        buildChatBody({ messages: [], tools: [weatherTool], toolChoice: 'required' }, BASE)
          .tool_choice,
      ).toBe('required')
      expect(
        buildChatBody(
          { messages: [], tools: [weatherTool], toolChoice: { type: 'tool', name: 'get_weather' } },
          BASE,
        ).tool_choice,
      ).toEqual({ type: 'function', function: { name: 'get_weather' } })
    })

    it('sends no tool_choice without tools', () => {
      const body = buildChatBody({ messages: [], toolChoice: 'required' }, BASE)
      expect(body).not.toHaveProperty('tools')
      expect(body).not.toHaveProperty('tool_choice')
    })
  })
})

describe('formatMessages', () => {
  it('puts the system prompt first', () => {
    expect(formatMessages([user('Hi')], 'Be brief.', false)).toEqual([
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'Hi' },
    ])
  })

  it('marks the system prompt as a cache breakpoint when caching is requested', () => {
    const body = buildChatBody(
      { messages: [user('Hi')], system: 'Long prompt', cacheControl: { type: 'ephemeral' } },
      BASE,
    )
    expect((body.messages as unknown[])[0]).toEqual({
      role: 'system',
      content: [{ type: 'text', text: 'Long prompt', cache_control: { type: 'ephemeral' } }],
    })
  })

  it('joins the text of a system message given as blocks', () => {
    expect(
      formatMessages(
        [
          {
            role: 'system',
            content: [
              { type: 'text', text: 'One' },
              { type: 'image', mediaType: 'image/png', data: 'AAA' },
              { type: 'text', text: 'Two' },
            ],
          },
        ],
        undefined,
        false,
      ),
    ).toEqual([{ role: 'system', content: 'One\nTwo' }])
  })

  it("replays an assistant message's reasoning, and only an assistant's", () => {
    expect(
      formatMessages(
        [
          { role: 'assistant', content: 'Answer', reasoning: 'Because' },
          { role: 'user', content: 'Ok', reasoning: 'ignored' },
        ],
        undefined,
        false,
      ),
    ).toEqual([
      { role: 'assistant', content: 'Answer', reasoning: 'Because' },
      { role: 'user', content: 'Ok' },
    ])
  })

  it('turns tool_use blocks into tool_calls and tool_result blocks into tool messages', () => {
    const messages = formatMessages(
      [
        {
          role: 'assistant',
          reasoning: 'Need the weather',
          content: [
            { type: 'text', text: 'Checking.' },
            { type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: 'Paris' } },
            { type: 'tool_use', id: 'call_2', name: 'get_weather', input: undefined },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'call_1', content: 'Sunny' },
            { type: 'tool_result', tool_use_id: 'call_2', content: { temperature: 20 } },
          ],
        },
      ],
      undefined,
      false,
    )
    expect(messages).toEqual([
      {
        role: 'assistant',
        content: 'Checking.',
        reasoning: 'Need the weather',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
          },
          { id: 'call_2', type: 'function', function: { name: 'get_weather', arguments: '{}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'Sunny' },
      { role: 'tool', tool_call_id: 'call_2', content: '{"temperature":20}' },
    ])
  })

  it('sends null content for an assistant turn with only tool calls', () => {
    const [message] = formatMessages(
      [{ role: 'assistant', content: [{ type: 'tool_use', id: 'c', name: 'n', input: {} }] }],
      undefined,
      false,
    )
    expect(message).toMatchObject({ role: 'assistant', content: null })
  })

  it('keeps an image riding a tool result as a following message', () => {
    expect(
      formatMessages(
        [
          user([
            { type: 'tool_result', tool_use_id: 'shot', content: 'Screenshot taken' },
            { type: 'image', mediaType: 'image/png', data: 'iVBOR' },
          ]),
        ],
        undefined,
        false,
      ),
    ).toEqual([
      { role: 'tool', tool_call_id: 'shot', content: 'Screenshot taken' },
      {
        role: 'user',
        content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,iVBOR' } }],
      },
    ])
  })

  it('sends a lone text block as a string and several parts as an array', () => {
    expect(formatMessages([user([{ type: 'text', text: 'Only' }])], undefined, false)).toEqual([
      { role: 'user', content: 'Only' },
    ])
    expect(
      formatMessages(
        [
          user([
            { type: 'text', text: 'What is this?' },
            { type: 'image', mediaType: 'image/jpeg', data: '/9j/' },
          ]),
        ],
        undefined,
        false,
      ),
    ).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'What is this?' },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/' } },
        ],
      },
    ])
  })
})

describe('formatContentPart', () => {
  it('sends a PDF as a file part', () => {
    expect(
      formatContentPart({ type: 'document', mediaType: 'application/pdf', data: 'JVBER' }),
    ).toEqual({
      type: 'file',
      file: { filename: 'document.pdf', file_data: 'data:application/pdf;base64,JVBER' },
    })
    expect(
      formatContentPart({
        type: 'document',
        mediaType: 'application/pdf',
        data: 'JVBER',
        filename: 'invoice.pdf',
      }),
    ).toMatchObject({ file: { filename: 'invoice.pdf' } })
  })

  it('sends WAV and MP3 audio as input_audio parts', () => {
    expect(formatContentPart({ type: 'audio', mediaType: 'audio/wav', data: 'UklG' })).toEqual({
      type: 'input_audio',
      input_audio: { data: 'UklG', format: 'wav' },
    })
    expect(formatContentPart({ type: 'audio', mediaType: 'audio/MPEG', data: 'SUQz' })).toEqual({
      type: 'input_audio',
      input_audio: { data: 'SUQz', format: 'mp3' },
    })
  })

  it('names attachments OpenRouter cannot take in a text placeholder', () => {
    expect(formatContentPart({ type: 'document', mediaType: 'text/csv', data: 'YQ==' })).toEqual({
      type: 'text',
      text: '[Document attachment (text/csv) — not supported by this provider]',
    })
    expect(formatContentPart({ type: 'audio', mediaType: 'audio/ogg', data: 'T2dn' })).toEqual({
      type: 'text',
      text: '[Audio attachment (audio/ogg) — not supported by this provider]',
    })
    expect(formatContentPart({ type: 'video', mediaType: 'video/mp4', data: 'AAAA' })).toEqual({
      type: 'text',
      text: '[Video attachment (video/mp4) — not supported by this provider]',
    })
  })
})
