/**
 * MCP protocol conformance for single JSON-RPC messages (`handleJsonRpc`):
 * lifecycle, ping, tools, resources, prompts and the JSON-RPC error codes.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest'

import type { McpProvider, McpRequestContext } from '@molecule/api-mcp'

import {
  MCP_ERROR_CODES,
  MCP_PROTOCOL_VERSION,
  MCP_SUPPORTED_PROTOCOL_VERSIONS,
} from '../protocol.js'
import { createProvider } from '../provider.js'
import { errorOf, initializeRequest, request, resultOf } from './helpers.js'

let mcp: McpProvider
let consoleError: MockInstance<typeof console.error>

beforeEach(() => {
  mcp = createProvider()
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('initialize', () => {
  it('answers with the default server identity and every capability', async () => {
    const result = resultOf(await mcp.handleJsonRpc(initializeRequest(7)))

    expect(result).toEqual({
      protocolVersion: '2025-03-26',
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: false },
        prompts: { listChanged: false },
      },
      serverInfo: { name: 'molecule-mcp-server', version: '1.0.0' },
    })
  })

  it('echoes the request id', async () => {
    const response = await mcp.handleJsonRpc(initializeRequest('init-abc'))

    expect(response).toMatchObject({ jsonrpc: '2.0', id: 'init-abc' })
  })

  it('reports the configured server info and instructions', async () => {
    const custom = createProvider({
      serverInfo: { name: 'acme-crm', version: '4.2.0', instructions: 'Use list_invoices first.' },
    })

    const result = resultOf(await custom.handleJsonRpc(initializeRequest()))

    expect(result.serverInfo).toEqual({ name: 'acme-crm', version: '4.2.0' })
    expect(result.instructions).toBe('Use list_invoices first.')
  })

  it.each(MCP_SUPPORTED_PROTOCOL_VERSIONS.map((version) => [version]))(
    'agrees to the supported revision %s',
    async (version) => {
      const result = resultOf(await mcp.handleJsonRpc(initializeRequest(1, version)))

      expect(result.protocolVersion).toBe(version)
    },
  )

  it.each([['2099-01-01'], ['2023-01-01'], ['not-a-date']])(
    'offers its newest revision when the client asks for unsupported %s',
    async (version) => {
      const result = resultOf(await mcp.handleJsonRpc(initializeRequest(1, version)))

      expect(result.protocolVersion).toBe(MCP_PROTOCOL_VERSION)
    },
  )

  it.each([
    ['missing', {}],
    ['a number', { protocolVersion: 20250326 }],
    ['empty', { protocolVersion: '' }],
  ])('rejects a protocolVersion that is %s with -32602', async (_label, params) => {
    const error = errorOf(await mcp.handleJsonRpc(request('initialize', params)))

    expect(error.code).toBe(MCP_ERROR_CODES.invalidParams)
    expect(error.message).toContain('protocolVersion')
  })
})

describe('notifications', () => {
  it('sends nothing back for notifications/initialized', async () => {
    await expect(
      mcp.handleJsonRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    ).resolves.toBeNull()
  })

  it('sends nothing back for an unknown notification', async () => {
    await expect(
      mcp.handleJsonRpc({ jsonrpc: '2.0', method: 'notifications/unheard-of', params: {} }),
    ).resolves.toBeNull()
  })

  it('does not run a request method sent without an id', async () => {
    const handler = vi.fn(() => ({ content: [{ type: 'text' as const, text: 'ran' }] }))
    mcp.registerTool({
      name: 'side_effect',
      description: 'Changes something.',
      inputSchema: { type: 'object' },
      handler,
    })

    const response = await mcp.handleJsonRpc({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name: 'side_effect' },
    })

    expect(response).toBeNull()
    expect(handler).not.toHaveBeenCalled()
  })

  it('ignores a client response to a server request', async () => {
    await expect(mcp.handleJsonRpc({ jsonrpc: '2.0', id: 5, result: {} })).resolves.toBeNull()
    await expect(
      mcp.handleJsonRpc({ jsonrpc: '2.0', id: 6, error: { code: -1, message: 'no' } }),
    ).resolves.toBeNull()
  })
})

describe('ping', () => {
  it('answers with an empty result', async () => {
    await expect(mcp.handleJsonRpc(request('ping', undefined, 'p1'))).resolves.toEqual({
      jsonrpc: '2.0',
      id: 'p1',
      result: {},
    })
  })
})

describe('tools', () => {
  beforeEach(() => {
    mcp.registerTool({
      name: 'echo',
      description: 'Echoes the text back.',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
      annotations: { readOnlyHint: true },
      handler: (args) => ({ content: [{ type: 'text', text: String(args.text) }] }),
    })
  })

  describe('tools/list', () => {
    it('lists each tool without its handler', async () => {
      const result = resultOf(await mcp.handleJsonRpc(request('tools/list')))

      expect(result).toEqual({
        tools: [
          {
            name: 'echo',
            description: 'Echoes the text back.',
            inputSchema: {
              type: 'object',
              properties: { text: { type: 'string' } },
              required: ['text'],
            },
            annotations: { readOnlyHint: true },
          },
        ],
      })
    })

    it('pages a long list with an opaque cursor', async () => {
      for (let index = 0; index < 150; index++) {
        mcp.registerTool({
          name: `tool_${index}`,
          description: `Tool number ${index}.`,
          inputSchema: { type: 'object' },
          handler: () => ({ content: [] }),
        })
      }

      const first = resultOf(await mcp.handleJsonRpc(request('tools/list')))
      expect(first.tools).toHaveLength(100)
      expect(first.nextCursor).toBeTypeOf('string')

      const second = resultOf(
        await mcp.handleJsonRpc(request('tools/list', { cursor: first.nextCursor })),
      )
      expect(second.tools).toHaveLength(51)
      expect(second).not.toHaveProperty('nextCursor')

      const names = [
        ...(first.tools as { name: string }[]),
        ...(second.tools as { name: string }[]),
      ].map((tool) => tool.name)
      expect(new Set(names).size).toBe(151)
    })

    it.each([['garbage!'], [12], ['MA'], ['']])('rejects cursor %j with -32602', async (cursor) => {
      const error = errorOf(await mcp.handleJsonRpc(request('tools/list', { cursor })))

      expect(error.code).toBe(MCP_ERROR_CODES.invalidParams)
      expect(error.message).toContain('cursor')
    })
  })

  describe('tools/call', () => {
    it('runs the handler with the arguments and the caller context', async () => {
      const handler = vi.fn((_args: Record<string, unknown>, ctx: McpRequestContext) => ({
        content: [{ type: 'text' as const, text: `hi ${ctx.userId}` }],
        structuredContent: { greeted: ctx.userId },
      }))
      mcp.registerTool({
        name: 'greet',
        description: 'Greets the caller.',
        inputSchema: { type: 'object', properties: { loud: { type: 'boolean' } } },
        handler,
      })
      const ctx: McpRequestContext = { userId: 'user-1', tenantId: 'org-1', scopes: ['read'] }

      const result = resultOf(
        await mcp.handleJsonRpc(
          request('tools/call', { name: 'greet', arguments: { loud: true } }),
          ctx,
        ),
      )

      expect(result).toEqual({
        content: [{ type: 'text', text: 'hi user-1' }],
        structuredContent: { greeted: 'user-1' },
      })
      expect(handler).toHaveBeenCalledWith({ loud: true }, ctx)
    })

    it('treats missing arguments as an empty object', async () => {
      const handler = vi.fn(() => ({ content: [] }))
      mcp.registerTool({
        name: 'no_args',
        description: 'Takes nothing.',
        inputSchema: { type: 'object', properties: {} },
        handler,
      })

      const result = resultOf(await mcp.handleJsonRpc(request('tools/call', { name: 'no_args' })))

      expect(result).toEqual({ content: [] })
      expect(handler).toHaveBeenCalledWith({}, {})
    })

    it('passes through an isError result the handler returns', async () => {
      mcp.registerTool({
        name: 'find_invoice',
        description: 'Finds an invoice.',
        inputSchema: { type: 'object' },
        handler: () => ({ content: [{ type: 'text', text: 'Invoice not found.' }], isError: true }),
      })

      const result = resultOf(
        await mcp.handleJsonRpc(request('tools/call', { name: 'find_invoice' })),
      )

      expect(result).toEqual({
        content: [{ type: 'text', text: 'Invoice not found.' }],
        isError: true,
      })
    })

    it('returns a thrown error as an isError result with its message and no stack', async () => {
      const failure = new Error('Database is read-only right now')
      mcp.registerTool({
        name: 'explode',
        description: 'Always throws.',
        inputSchema: { type: 'object' },
        handler: async () => {
          throw failure
        },
      })

      const response = await mcp.handleJsonRpc(request('tools/call', { name: 'explode' }, 9))
      const result = resultOf(response)

      expect(response).toMatchObject({ id: 9 })
      expect(result).toEqual({
        content: [{ type: 'text', text: 'Database is read-only right now' }],
        isError: true,
      })
      const serialized = JSON.stringify(response)
      expect(failure.stack).toBeTypeOf('string')
      expect(serialized).not.toContain(String(failure.stack))
      expect(serialized).not.toMatch(/\bat .+\.(ts|js):\d+/)
      expect(consoleError).toHaveBeenCalledWith('[mcp-http] tool "explode" threw', failure)
    })

    it('uses a generic message when the thrown value carries none', async () => {
      mcp.registerTool({
        name: 'throws_string',
        description: 'Throws a bare string.',
        inputSchema: { type: 'object' },
        handler: () => {
          throw 'secret internals'
        },
      })

      const result = resultOf(
        await mcp.handleJsonRpc(request('tools/call', { name: 'throws_string' })),
      )

      expect(result).toEqual({
        content: [{ type: 'text', text: 'Tool "throws_string" failed.' }],
        isError: true,
      })
      expect(JSON.stringify(result)).not.toContain('secret internals')
    })

    it('reports a handler result without a content array as an isError result', async () => {
      mcp.registerTool({
        name: 'broken',
        description: 'Returns the wrong shape.',
        inputSchema: { type: 'object' },
        handler: () => JSON.parse('{"text":"oops"}'),
      })

      const result = resultOf(await mcp.handleJsonRpc(request('tools/call', { name: 'broken' })))

      expect(result).toEqual({
        content: [{ type: 'text', text: 'Tool "broken" returned an invalid result.' }],
        isError: true,
      })
    })

    it('answers an unknown tool with -32602', async () => {
      const error = errorOf(
        await mcp.handleJsonRpc(request('tools/call', { name: 'does_not_exist' })),
      )

      expect(error).toEqual({
        code: MCP_ERROR_CODES.invalidParams,
        message: 'Unknown tool: does_not_exist',
      })
    })

    it.each([
      ['a missing name', {}],
      ['a non-string name', { name: 42 }],
      ['non-object arguments', { name: 'echo', arguments: ['hi'] }],
      ['string arguments', { name: 'echo', arguments: 'hi' }],
    ])('answers %s with -32602', async (_label, params) => {
      const error = errorOf(await mcp.handleJsonRpc(request('tools/call', params)))

      expect(error.code).toBe(MCP_ERROR_CODES.invalidParams)
    })

    describe('argument checks against the input schema', () => {
      const handler = vi.fn(() => ({ content: [] }))

      beforeEach(() => {
        handler.mockClear()
        mcp.registerTool({
          name: 'create_invoice',
          description: 'Creates an invoice.',
          inputSchema: {
            type: 'object',
            properties: {
              amount: { type: 'number' },
              count: { type: 'integer' },
              currency: { type: 'string', enum: ['EUR', 'USD'] },
              memo: { type: ['string', 'null'] },
              lines: { type: 'array' },
              meta: { type: 'object' },
              paid: { type: 'boolean' },
              anything: { description: 'No type keyword.' },
              custom: { type: 'decimal' },
            },
            required: ['amount', 'currency'],
            additionalProperties: false,
          },
          handler,
        })
      })

      it('runs the handler when every argument fits', async () => {
        const args = {
          amount: 12.5,
          count: 3,
          currency: 'EUR',
          memo: null,
          lines: [],
          meta: {},
          paid: false,
          anything: { nested: true },
          custom: '1.50',
        }

        const result = resultOf(
          await mcp.handleJsonRpc(
            request('tools/call', { name: 'create_invoice', arguments: args }),
          ),
        )

        expect(result).toEqual({ content: [] })
        expect(handler).toHaveBeenCalledWith(args, {})
      })

      it.each([
        [{ currency: 'EUR' }, '"amount" is required.'],
        [{ amount: '12', currency: 'EUR' }, '"amount" must be a number.'],
        [{ amount: 1, currency: 'EUR', count: 1.5 }, '"count" must be an integer.'],
        [{ amount: 1, currency: 'GBP' }, '"currency" must be one of "EUR", "USD".'],
        [{ amount: 1, currency: 'EUR', memo: 5 }, '"memo" must be a string or null.'],
        [{ amount: 1, currency: 'EUR', lines: {} }, '"lines" must be an array.'],
        [{ amount: 1, currency: 'EUR', meta: [] }, '"meta" must be an object.'],
        [{ amount: 1, currency: 'EUR', paid: 'yes' }, '"paid" must be a boolean.'],
        [
          { amount: 1, currency: 'EUR', userId: 'someone-else' },
          '"userId" is not an accepted argument.',
        ],
      ])('rejects %j as an isError result naming the argument', async (args, problem) => {
        const result = resultOf(
          await mcp.handleJsonRpc(
            request('tools/call', { name: 'create_invoice', arguments: args }),
          ),
        )

        expect(result).toEqual({
          content: [
            { type: 'text', text: `Invalid arguments for tool "create_invoice": ${problem}` },
          ],
          isError: true,
        })
        expect(handler).not.toHaveBeenCalled()
      })

      it('accepts extra arguments when additionalProperties is not false', async () => {
        const open = vi.fn(() => ({ content: [] }))
        mcp.registerTool({
          name: 'open_schema',
          description: 'Accepts anything.',
          inputSchema: { type: 'object', properties: { known: { type: 'string' } } },
          handler: open,
        })

        resultOf(
          await mcp.handleJsonRpc(
            request('tools/call', { name: 'open_schema', arguments: { known: 'a', extra: 1 } }),
          ),
        )

        expect(open).toHaveBeenCalledWith({ known: 'a', extra: 1 }, {})
      })
    })
  })
})

describe('resources', () => {
  const read = vi.fn(async (uri: string, ctx: McpRequestContext) => ({
    uri,
    mimeType: 'application/json',
    text: JSON.stringify({ owner: ctx.userId }),
  }))

  beforeEach(() => {
    read.mockClear()
    mcp.registerResource({
      uri: 'app://invoices/recent',
      name: 'Recent invoices',
      description: 'The ten newest invoices.',
      mimeType: 'application/json',
      read,
    })
    mcp.registerResource({
      uri: 'app://logo',
      name: 'Logo',
      read: async (uri) => ({ uri, blob: 'iVBORw0KGgo=' }),
    })
  })

  it('resources/list lists each resource without its reader', async () => {
    const result = resultOf(await mcp.handleJsonRpc(request('resources/list')))

    expect(result).toEqual({
      resources: [
        {
          uri: 'app://invoices/recent',
          name: 'Recent invoices',
          description: 'The ten newest invoices.',
          mimeType: 'application/json',
        },
        { uri: 'app://logo', name: 'Logo' },
      ],
    })
  })

  it('resources/list rejects a bad cursor with -32602', async () => {
    const error = errorOf(await mcp.handleJsonRpc(request('resources/list', { cursor: 'nope' })))

    expect(error.code).toBe(MCP_ERROR_CODES.invalidParams)
  })

  it('resources/templates/list answers with an empty list', async () => {
    const result = resultOf(await mcp.handleJsonRpc(request('resources/templates/list')))

    expect(result).toEqual({ resourceTemplates: [] })
  })

  it('resources/read returns text contents read with the caller context', async () => {
    const ctx: McpRequestContext = { userId: 'user-7' }

    const result = resultOf(
      await mcp.handleJsonRpc(request('resources/read', { uri: 'app://invoices/recent' }), ctx),
    )

    expect(result).toEqual({
      contents: [
        {
          uri: 'app://invoices/recent',
          mimeType: 'application/json',
          text: '{"owner":"user-7"}',
        },
      ],
    })
    expect(read).toHaveBeenCalledWith('app://invoices/recent', ctx)
  })

  it('resources/read returns blob contents', async () => {
    const result = resultOf(
      await mcp.handleJsonRpc(request('resources/read', { uri: 'app://logo' })),
    )

    expect(result).toEqual({ contents: [{ uri: 'app://logo', blob: 'iVBORw0KGgo=' }] })
  })

  it('resources/read falls back to the registered MIME type and URI', async () => {
    mcp.registerResource({
      uri: 'app://notes',
      name: 'Notes',
      mimeType: 'text/markdown',
      read: async () => JSON.parse('{"text":"# Notes"}'),
    })

    const result = resultOf(
      await mcp.handleJsonRpc(request('resources/read', { uri: 'app://notes' })),
    )

    expect(result).toEqual({
      contents: [{ uri: 'app://notes', mimeType: 'text/markdown', text: '# Notes' }],
    })
  })

  it('resources/read answers an unknown URI with -32002 naming it', async () => {
    const error = errorOf(
      await mcp.handleJsonRpc(request('resources/read', { uri: 'app://missing' })),
    )

    expect(error).toEqual({
      code: MCP_ERROR_CODES.resourceNotFound,
      message: 'Resource not found: app://missing',
      data: { uri: 'app://missing' },
    })
  })

  it('resources/read answers a missing uri with -32602', async () => {
    const error = errorOf(await mcp.handleJsonRpc(request('resources/read', {})))

    expect(error.code).toBe(MCP_ERROR_CODES.invalidParams)
  })

  it('resources/read answers a throwing reader with -32603 and no stack', async () => {
    const failure = new Error('Storage bucket unavailable')
    mcp.registerResource({
      uri: 'app://flaky',
      name: 'Flaky',
      read: async () => {
        throw failure
      },
    })

    const response = await mcp.handleJsonRpc(request('resources/read', { uri: 'app://flaky' }))

    expect(errorOf(response)).toEqual({
      code: MCP_ERROR_CODES.internalError,
      message: 'Storage bucket unavailable',
    })
    expect(JSON.stringify(response)).not.toContain(String(failure.stack))
    expect(consoleError).toHaveBeenCalledWith('[mcp-http] resource "app://flaky" threw', failure)
  })

  it('resources/read answers contents without text or blob with -32603', async () => {
    mcp.registerResource({
      uri: 'app://empty',
      name: 'Empty',
      read: async (uri) => ({ uri }),
    })

    const error = errorOf(
      await mcp.handleJsonRpc(request('resources/read', { uri: 'app://empty' })),
    )

    expect(error.code).toBe(MCP_ERROR_CODES.internalError)
    expect(error.message).toBe('Resource app://empty returned no "text" or "blob".')
  })
})

describe('prompts', () => {
  const get = vi.fn(async (args: Record<string, string>, ctx: McpRequestContext) => ({
    description: 'Summarize one invoice',
    messages: [
      {
        role: 'user' as const,
        content: { type: 'text' as const, text: `Summarize ${args.invoiceId} for ${ctx.userId}` },
      },
    ],
  }))

  beforeEach(() => {
    get.mockClear()
    mcp.registerPrompt({
      name: 'summarize_invoice',
      description: 'Summarizes an invoice.',
      arguments: [
        { name: 'invoiceId', description: 'The invoice id.', required: true },
        { name: 'tone', required: false },
      ],
      get,
    })
    mcp.registerPrompt({
      name: 'bare',
      get: async () => ({ messages: [] }),
    })
  })

  it('prompts/list lists each prompt without its builder', async () => {
    const result = resultOf(await mcp.handleJsonRpc(request('prompts/list')))

    expect(result).toEqual({
      prompts: [
        {
          name: 'summarize_invoice',
          description: 'Summarizes an invoice.',
          arguments: [
            { name: 'invoiceId', description: 'The invoice id.', required: true },
            { name: 'tone', required: false },
          ],
        },
        { name: 'bare' },
      ],
    })
  })

  it('prompts/list rejects a bad cursor with -32602', async () => {
    const error = errorOf(await mcp.handleJsonRpc(request('prompts/list', { cursor: 'zz' })))

    expect(error.code).toBe(MCP_ERROR_CODES.invalidParams)
  })

  it('prompts/get builds the messages from the arguments and caller context', async () => {
    const ctx: McpRequestContext = { userId: 'user-3' }

    const result = resultOf(
      await mcp.handleJsonRpc(
        request('prompts/get', { name: 'summarize_invoice', arguments: { invoiceId: 'inv-9' } }),
        ctx,
      ),
    )

    expect(result).toEqual({
      description: 'Summarize one invoice',
      messages: [{ role: 'user', content: { type: 'text', text: 'Summarize inv-9 for user-3' } }],
    })
    expect(get).toHaveBeenCalledWith({ invoiceId: 'inv-9' }, ctx)
  })

  it('prompts/get works without arguments for a prompt that needs none', async () => {
    const result = resultOf(await mcp.handleJsonRpc(request('prompts/get', { name: 'bare' })))

    expect(result).toEqual({ messages: [] })
  })

  it.each([
    ['an unknown prompt', { name: 'nope' }, 'Unknown prompt: nope'],
    ['a missing name', {}, 'Invalid params: "name" must be a string.'],
    [
      'a missing required argument',
      { name: 'summarize_invoice', arguments: { tone: 'dry' } },
      'Invalid params: prompt "summarize_invoice" needs the argument "invoiceId".',
    ],
    [
      'a non-string argument',
      { name: 'summarize_invoice', arguments: { invoiceId: 9 } },
      'Invalid params: prompt argument "invoiceId" must be a string.',
    ],
    [
      'non-object arguments',
      { name: 'summarize_invoice', arguments: 'inv-9' },
      'Invalid params: "arguments" must be an object.',
    ],
  ])('prompts/get answers %s with -32602', async (_label, params, message) => {
    const error = errorOf(await mcp.handleJsonRpc(request('prompts/get', params)))

    expect(error).toEqual({ code: MCP_ERROR_CODES.invalidParams, message })
    expect(get).not.toHaveBeenCalled()
  })

  it('prompts/get answers a throwing builder with -32603 and no stack', async () => {
    const failure = new Error('Template store offline')
    mcp.registerPrompt({
      name: 'flaky',
      get: async () => {
        throw failure
      },
    })

    const response = await mcp.handleJsonRpc(request('prompts/get', { name: 'flaky' }))

    expect(errorOf(response)).toEqual({
      code: MCP_ERROR_CODES.internalError,
      message: 'Template store offline',
    })
    expect(JSON.stringify(response)).not.toContain(String(failure.stack))
  })

  it('prompts/get answers a result without messages with -32603', async () => {
    mcp.registerPrompt({ name: 'hollow', get: async () => JSON.parse('{}') })

    const error = errorOf(await mcp.handleJsonRpc(request('prompts/get', { name: 'hollow' })))

    expect(error).toEqual({
      code: MCP_ERROR_CODES.internalError,
      message: 'Prompt "hollow" returned no messages.',
    })
  })
})

describe('JSON-RPC error codes', () => {
  it('-32601 for an unknown method, echoing the id', async () => {
    await expect(mcp.handleJsonRpc(request('tools/destroy', {}, 'x1'))).resolves.toEqual({
      jsonrpc: '2.0',
      id: 'x1',
      error: { code: MCP_ERROR_CODES.methodNotFound, message: 'Method not found: tools/destroy' },
    })
  })

  it('-32601 for a method this server does not offer', async () => {
    const error = errorOf(await mcp.handleJsonRpc(request('logging/setLevel', { level: 'info' })))

    expect(error.code).toBe(MCP_ERROR_CODES.methodNotFound)
  })

  it.each([
    ['null', null],
    ['a string', 'tools/list'],
    ['a number', 42],
    ['an array', [request('ping')]],
  ])('-32600 with id null for a message that is %s', async (_label, payload) => {
    await expect(mcp.handleJsonRpc(payload)).resolves.toEqual({
      jsonrpc: '2.0',
      id: null,
      error: {
        code: MCP_ERROR_CODES.invalidRequest,
        message: 'Invalid Request: a JSON-RPC message must be an object.',
      },
    })
  })

  it('-32600 echoing the id when jsonrpc is not "2.0"', async () => {
    const response = await mcp.handleJsonRpc({ jsonrpc: '1.0', id: 3, method: 'ping' })

    expect(response).toMatchObject({ id: 3 })
    expect(errorOf(response).code).toBe(MCP_ERROR_CODES.invalidRequest)
  })

  it('-32600 when jsonrpc is missing', async () => {
    const error = errorOf(await mcp.handleJsonRpc({ id: 3, method: 'ping' }))

    expect(error.code).toBe(MCP_ERROR_CODES.invalidRequest)
  })

  it.each([
    ['null', null],
    ['an object', { n: 1 }],
    ['a boolean', true],
    ['NaN', Number.NaN],
  ])('-32600 with id null when the id is %s', async (_label, id) => {
    const response = await mcp.handleJsonRpc({ jsonrpc: '2.0', id, method: 'ping' })

    expect(response).toMatchObject({ id: null })
    expect(errorOf(response).code).toBe(MCP_ERROR_CODES.invalidRequest)
  })

  it.each([
    ['missing', { jsonrpc: '2.0', id: 1 }],
    ['not a string', { jsonrpc: '2.0', id: 1, method: 7 }],
    ['empty', { jsonrpc: '2.0', id: 1, method: '' }],
  ])('-32600 when the method is %s', async (_label, payload) => {
    const response = await mcp.handleJsonRpc(payload)

    expect(response).toMatchObject({ id: 1 })
    expect(errorOf(response).code).toBe(MCP_ERROR_CODES.invalidRequest)
  })

  it.each([
    ['an array', ['positional']],
    ['a string', 'text'],
    ['null', null],
  ])('-32602 when params is %s', async (_label, params) => {
    const error = errorOf(
      await mcp.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'ping', params }),
    )

    expect(error).toEqual({
      code: MCP_ERROR_CODES.invalidParams,
      message: 'Invalid params: "params" must be an object.',
    })
  })

  it('-32603 when the provider itself fails unexpectedly, without throwing', async () => {
    const hostile = {
      jsonrpc: '2.0',
      id: 11,
      get method(): string {
        throw new Error('getter blew up')
      },
    }

    const response = await mcp.handleJsonRpc(hostile)

    expect(response).toEqual({
      jsonrpc: '2.0',
      id: 11,
      error: { code: MCP_ERROR_CODES.internalError, message: 'Internal error' },
    })
    expect(JSON.stringify(response)).not.toContain('getter blew up')
  })

  it('-32603 with id null when even the id cannot be read', async () => {
    const hostile = {
      jsonrpc: '2.0',
      get id(): number {
        throw new Error('id getter blew up')
      },
      method: 'ping',
    }

    await expect(mcp.handleJsonRpc(hostile)).resolves.toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: MCP_ERROR_CODES.internalError, message: 'Internal error' },
    })
  })

  it('omits data from an error that carries none', async () => {
    const response = await mcp.handleJsonRpc(request('tools/call', { name: 'missing' }))

    expect(errorOf(response)).not.toHaveProperty('data')
  })
})
