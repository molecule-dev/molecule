/**
 * Tests for building the Converse request body.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import type { AITool, ChatParams } from '@molecule/api-ai'

import {
  BEDROCK_REASONING_SIGNATURE_PREFIX,
  buildConverseRequest,
  CONVERSATION_OPENER,
  toConverseMessages,
} from '../request.js'
import type { BedrockToolConfig } from '../types.js'

const options = { maxTokens: 1024, requestId: 'req-123' }

const weatherTool: AITool = {
  name: 'get_weather',
  description: 'Current weather for a city',
  parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  execute: async () => ({}),
}

describe('buildConverseRequest', () => {
  it('builds the minimal body: messages, inferenceConfig and request metadata', () => {
    const body = buildConverseRequest({ messages: [{ role: 'user', content: 'Hi' }] }, options)

    expect(body).toEqual({
      messages: [{ role: 'user', content: [{ text: 'Hi' }] }],
      inferenceConfig: { maxTokens: 1024 },
      requestMetadata: { molRequestId: 'req-123' },
    })
  })

  it('sends system prompts, temperature and at most 4 non-empty stop sequences', () => {
    const body = buildConverseRequest(
      {
        system: 'Be brief.',
        messages: [
          { role: 'system', content: [{ type: 'text', text: 'Answer in French.' }] },
          { role: 'user', content: 'Hi' },
        ],
        stop: ['', 'A', 'B', 'C', 'D', 'E'],
      },
      { ...options, temperature: 0.2 },
    )

    expect(body.system).toEqual([{ text: 'Be brief.' }, { text: 'Answer in French.' }])
    expect(body.inferenceConfig).toEqual({
      maxTokens: 1024,
      temperature: 0.2,
      stopSequences: ['A', 'B', 'C', 'D'],
    })
  })

  it('maps tools, descriptions and every tool choice', () => {
    const silentTool: AITool = { ...weatherTool, name: 'noop', description: '  ' }
    const make = (toolChoice?: ChatParams['toolChoice']): BedrockToolConfig | undefined =>
      buildConverseRequest(
        {
          messages: [{ role: 'user', content: 'Hi' }],
          tools: [weatherTool, silentTool],
          toolChoice,
        },
        options,
      ).toolConfig

    expect(make()).toEqual({
      tools: [
        {
          toolSpec: {
            name: 'get_weather',
            description: 'Current weather for a city',
            inputSchema: { json: weatherTool.parameters },
          },
        },
        { toolSpec: { name: 'noop', inputSchema: { json: weatherTool.parameters } } },
      ],
    })
    expect(make('auto')).not.toHaveProperty('toolChoice')
    expect(make('required')?.toolChoice).toEqual({ any: {} })
    expect(make({ type: 'tool', name: 'get_weather' })?.toolChoice).toEqual({
      tool: { name: 'get_weather' },
    })
  })

  it('omits toolConfig when no tools are passed', () => {
    const body = buildConverseRequest(
      { messages: [{ role: 'user', content: 'Hi' }], tools: [], toolChoice: 'required' },
      options,
    )
    expect(body).not.toHaveProperty('toolConfig')
  })

  it('adds cache points after the system prompt and the tools when cacheControl is set', () => {
    const body = buildConverseRequest(
      {
        system: 'Long stable prompt',
        messages: [{ role: 'user', content: 'Hi' }],
        tools: [weatherTool],
        cacheControl: { type: 'ephemeral' },
      },
      options,
    )
    expect(body.system).toEqual([
      { text: 'Long stable prompt' },
      { cachePoint: { type: 'default' } },
    ])
    expect(body.toolConfig?.tools.at(-1)).toEqual({ cachePoint: { type: 'default' } })
  })

  it('does not add a lone system cache point when there is no system prompt', () => {
    const body = buildConverseRequest(
      { messages: [{ role: 'user', content: 'Hi' }], cacheControl: { type: 'ephemeral' } },
      options,
    )
    expect(body).not.toHaveProperty('system')
  })

  it('merges extraBody as a base the structural fields override', () => {
    const body = buildConverseRequest(
      {
        messages: [{ role: 'user', content: 'Hi' }],
        maxTokens: 50,
        extraBody: {
          additionalModelRequestFields: { top_k: 40 },
          guardrailConfig: { guardrailIdentifier: 'g1', guardrailVersion: '1' },
          inferenceConfig: { topP: 0.9, maxTokens: 99999 },
          requestMetadata: { tenant: 'acme', molRequestId: 'spoofed', bad: 'no\nnewlines!' },
          messages: 'ignored',
        },
      },
      { ...options, temperature: 0.5 },
    )

    expect(body.additionalModelRequestFields).toEqual({ top_k: 40 })
    expect(body.guardrailConfig).toEqual({ guardrailIdentifier: 'g1', guardrailVersion: '1' })
    expect(body.inferenceConfig).toEqual({ topP: 0.9, maxTokens: 1024, temperature: 0.5 })
    expect(body.requestMetadata).toEqual({ tenant: 'acme', molRequestId: 'req-123' })
    expect(body.messages).toEqual([{ role: 'user', content: [{ text: 'Hi' }] }])
  })

  it('records a valid endUserId in requestMetadata and drops one outside the allowed set', () => {
    const good = buildConverseRequest(
      { messages: [{ role: 'user', content: 'Hi' }], endUserId: 'u_9f86d081+/=' },
      options,
    )
    expect(good.requestMetadata).toEqual({ molRequestId: 'req-123', endUserId: 'u_9f86d081+/=' })

    const bad = buildConverseRequest(
      { messages: [{ role: 'user', content: 'Hi' }], endUserId: 'user<script>' },
      { ...options, requestId: 'x'.repeat(300) },
    )
    expect(bad).not.toHaveProperty('requestMetadata')
  })
})

describe('toConverseMessages', () => {
  it('maps media blocks by media type, and unsupported ones to a placeholder', () => {
    const { messages } = toConverseMessages(
      [
        {
          role: 'user',
          content: [
            { type: 'image', mediaType: 'image/PNG; charset=binary', data: 'aW1n' },
            { type: 'image', mediaType: 'image/tiff', data: 'aW1n' },
            {
              type: 'document',
              mediaType: 'application/pdf',
              data: 'cGRm',
              filename: 'Q3 report!.pdf',
            },
            {
              type: 'document',
              mediaType: 'application/pdf',
              data: 'cGRm',
              filename: 'Q3 report?.pdf',
            },
            { type: 'document', mediaType: 'text/markdown', data: 'bWQ=' },
            { type: 'document', mediaType: 'application/zip', data: 'emlw' },
            { type: 'audio', mediaType: 'audio/mpeg', data: 'bXAz' },
            { type: 'audio', mediaType: 'audio/midi', data: 'bWlk' },
            { type: 'video', mediaType: 'video/quicktime', data: 'bW92' },
            { type: 'video', mediaType: 'video/x-unknown', data: 'eA==' },
          ],
        },
      ],
      undefined,
    )

    expect(messages[0].content).toEqual([
      { image: { format: 'png', source: { bytes: 'aW1n' } } },
      { text: '[Image attachment (image/tiff) — not supported by this provider]' },
      { document: { format: 'pdf', name: 'Q3 report-', source: { bytes: 'cGRm' } } },
      { document: { format: 'pdf', name: 'Q3 report- (2)', source: { bytes: 'cGRm' } } },
      { document: { format: 'md', name: 'document', source: { bytes: 'bWQ=' } } },
      { text: '[Document attachment (application/zip) — not supported by this provider]' },
      { audio: { format: 'mp3', source: { bytes: 'bXAz' } } },
      { text: '[Audio attachment (audio/midi) — not supported by this provider]' },
      { video: { format: 'mov', source: { bytes: 'bW92' } } },
      { text: '[Video attachment (video/x-unknown) — not supported by this provider]' },
    ])
  })

  it('maps tool calls and results, results first in their user turn', () => {
    const { messages } = toConverseMessages(
      [
        { role: 'user', content: 'Weather in Paris?' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Checking.' },
            { type: 'tool_use', id: 'tu_1', name: 'get_weather', input: { city: 'Paris' } },
            { type: 'tool_use', id: 'tu_2', name: 'get_weather', input: 'not an object' },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'image', mediaType: 'image/jpeg', data: 'c2hvdA==' },
            { type: 'tool_result', tool_use_id: 'tu_1', content: 'Sunny' },
            { type: 'tool_result', tool_use_id: 'tu_2', content: { temp: 21 } },
            { type: 'tool_result', tool_use_id: 'tu_3', content: '' },
          ],
        },
      ],
      undefined,
    )

    expect(messages[1]).toEqual({
      role: 'assistant',
      content: [
        { text: 'Checking.' },
        { toolUse: { toolUseId: 'tu_1', name: 'get_weather', input: { city: 'Paris' } } },
        { toolUse: { toolUseId: 'tu_2', name: 'get_weather', input: {} } },
      ],
    })
    expect(messages[2]).toEqual({
      role: 'user',
      content: [
        { toolResult: { toolUseId: 'tu_1', content: [{ text: 'Sunny' }] } },
        { toolResult: { toolUseId: 'tu_2', content: [{ text: '{"temp":21}' }] } },
        { toolResult: { toolUseId: 'tu_3', content: [{ text: '(empty result)' }] } },
        { image: { format: 'jpeg', source: { bytes: 'c2hvdA==' } } },
      ],
    })
  })

  it('drops blank text and empty messages, and merges consecutive same-role turns', () => {
    const { messages } = toConverseMessages(
      [
        { role: 'user', content: 'First' },
        { role: 'assistant', content: '   ' },
        {
          role: 'user',
          content: [
            { type: 'text', text: '' },
            { type: 'text', text: 'Second' },
          ],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }] },
        { role: 'assistant', content: 'Reply' },
      ],
      '   ',
    )

    expect(messages).toEqual([
      {
        role: 'user',
        content: [
          { toolResult: { toolUseId: 'tu_1', content: [{ text: 'ok' }] } },
          { text: 'First' },
          { text: 'Second' },
        ],
      },
      { role: 'assistant', content: [{ text: 'Reply' }] },
    ])
  })

  it('opens a conversation that starts with the assistant with a neutral user turn', () => {
    const { messages } = toConverseMessages(
      [
        { role: 'system', content: 'Rules' },
        { role: 'assistant', content: 'Hi! Which city are you visiting?' },
        { role: 'user', content: 'Paris' },
      ],
      undefined,
    )
    expect(messages).toEqual([
      { role: 'user', content: [{ text: CONVERSATION_OPENER }] },
      { role: 'assistant', content: [{ text: 'Hi! Which city are you visiting?' }] },
      { role: 'user', content: [{ text: 'Paris' }] },
    ])
    expect(CONVERSATION_OPENER.trim()).not.toBe('')
  })

  it('leaves a conversation that starts with the user unchanged, and an empty one empty', () => {
    expect(toConverseMessages([{ role: 'user', content: 'Hi' }], undefined).messages).toEqual([
      { role: 'user', content: [{ text: 'Hi' }] },
    ])
    expect(toConverseMessages([], undefined).messages).toEqual([])
  })

  it('replays signed reasoning at the head of an assistant tool-call turn', () => {
    const { messages } = toConverseMessages(
      [
        { role: 'user', content: 'Weather?' },
        {
          role: 'assistant',
          reasoning: 'I should call the tool.',
          content: [
            {
              type: 'tool_use',
              id: 'tu_1',
              name: 'get_weather',
              input: { city: 'Paris' },
              signature: `${BEDROCK_REASONING_SIGNATURE_PREFIX}sig-abc`,
            },
          ],
        },
      ],
      undefined,
    )

    expect(messages[1].content[0]).toEqual({
      reasoningContent: {
        reasoningText: { text: 'I should call the tool.', signature: 'sig-abc' },
      },
    })
    expect(messages[1].content[1]).toHaveProperty('toolUse')
  })

  it('does not replay reasoning without a Bedrock signature', () => {
    const turn = (signature?: string, reasoning?: string): unknown =>
      toConverseMessages(
        [
          {
            role: 'assistant',
            ...(reasoning ? { reasoning } : {}),
            content: [
              {
                type: 'tool_use',
                id: 'tu_1',
                name: 't',
                input: {},
                ...(signature ? { signature } : {}),
              },
            ],
          },
        ],
        undefined,
      ).messages.find((message) => message.role === 'assistant')?.content

    const toolOnly = [{ toolUse: { toolUseId: 'tu_1', name: 't', input: {} } }]
    expect(turn(undefined, 'thoughts')).toEqual(toolOnly)
    // A token another provider minted (a Gemini thought signature).
    expect(turn('gemini-thought-signature', 'thoughts')).toEqual(toolOnly)
    expect(turn(BEDROCK_REASONING_SIGNATURE_PREFIX, 'thoughts')).toEqual(toolOnly)
    expect(turn(`${BEDROCK_REASONING_SIGNATURE_PREFIX}sig`)).toEqual(toolOnly)
  })
})
