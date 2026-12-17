/**
 * Tests for the MCP bond accessors, against the real `@molecule/api-bond` registry.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { get as bondGet, unbond, validateBonds } from '@molecule/api-bond'

import * as mcp from '../index.js'
import {
  BOND_TYPE,
  getProvider,
  handleMcpHttpRequest,
  hasProvider,
  registerPrompt,
  registerResource,
  registerTool,
  requireProvider,
  setProvider,
} from '../provider.js'
import type {
  McpHttpRequest,
  McpHttpResponse,
  McpPromptDefinition,
  McpProvider,
  McpRequestContext,
  McpResourceDefinition,
  McpToolDefinition,
} from '../types.js'

const ok: McpHttpResponse = {
  status: 200,
  headers: { 'content-type': 'application/json' },
  body: '{"jsonrpc":"2.0","id":1,"result":{}}',
}

const createMockProvider = (overrides: Partial<McpProvider> = {}): McpProvider => ({
  registerTool: vi.fn<McpProvider['registerTool']>(),
  unregisterTool: vi.fn<McpProvider['unregisterTool']>(),
  registerResource: vi.fn<McpProvider['registerResource']>(),
  unregisterResource: vi.fn<McpProvider['unregisterResource']>(),
  registerPrompt: vi.fn<McpProvider['registerPrompt']>(),
  unregisterPrompt: vi.fn<McpProvider['unregisterPrompt']>(),
  listTools: vi.fn<McpProvider['listTools']>().mockReturnValue([]),
  listResources: vi.fn<McpProvider['listResources']>().mockReturnValue([]),
  listPrompts: vi.fn<McpProvider['listPrompts']>().mockReturnValue([]),
  handleJsonRpc: vi.fn<McpProvider['handleJsonRpc']>().mockResolvedValue(null),
  handleHttpRequest: vi.fn<McpProvider['handleHttpRequest']>().mockResolvedValue(ok),
  ...overrides,
})

const tool: McpToolDefinition = {
  name: 'echo',
  description: 'Echoes the text back.',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  annotations: { readOnlyHint: true },
  handler: (args) => ({ content: [{ type: 'text', text: String(args.text) }] }),
}

const resource: McpResourceDefinition = {
  uri: 'app://status',
  name: 'Status',
  mimeType: 'text/plain',
  read: async (uri) => ({ uri, mimeType: 'text/plain', text: 'ok' }),
}

const prompt: McpPromptDefinition = {
  name: 'summarize',
  arguments: [{ name: 'topic', required: true }],
  get: async (args) => ({
    messages: [{ role: 'user', content: { type: 'text', text: `Summarize ${args.topic}` } }],
  }),
}

describe('@molecule/api-mcp provider accessors', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  afterEach(() => {
    // Drain anything a test left buffered so it cannot leak into the next one.
    setProvider(createMockProvider())
    unbond(BOND_TYPE)
  })

  it("registers providers under the 'mcp' bond type", () => {
    expect(BOND_TYPE).toBe('mcp')
    const provider = createMockProvider()
    setProvider(provider)
    expect(bondGet(BOND_TYPE)).toBe(provider)
  })

  describe('when no provider is bonded', () => {
    it('hasProvider returns false', () => {
      expect(hasProvider()).toBe(false)
    })

    it('getProvider returns undefined instead of throwing', () => {
      expect(getProvider()).toBeUndefined()
    })

    it('requireProvider throws an error naming the mcp bond', () => {
      expect(() => requireProvider()).toThrow(/mcp/)
    })

    it('handleMcpHttpRequest rejects instead of answering', async () => {
      await expect(handleMcpHttpRequest({ method: 'POST', headers: {} })).rejects.toThrow(/mcp/)
    })

    it('validateBonds reports the missing mcp bond at startup', () => {
      expect(() => validateBonds()).toThrow(/Missing required bond providers: .*mcp/)
    })

    it('keeps registrations and hands them to the provider once it is bonded, in order', () => {
      const second: McpToolDefinition = { ...tool, name: 'second' }
      expect(() => {
        registerTool(tool)
        registerTool(second)
        registerResource(resource)
        registerPrompt(prompt)
      }).not.toThrow()

      const provider = createMockProvider()
      setProvider(provider)

      expect(provider.registerTool).toHaveBeenNthCalledWith(1, tool)
      expect(provider.registerTool).toHaveBeenNthCalledWith(2, second)
      expect(provider.registerResource).toHaveBeenCalledExactlyOnceWith(resource)
      expect(provider.registerPrompt).toHaveBeenCalledExactlyOnceWith(prompt)
    })

    it('hands buffered registrations over only once', () => {
      registerTool(tool)
      const first = createMockProvider()
      setProvider(first)
      const second = createMockProvider()
      setProvider(second)

      expect(first.registerTool).toHaveBeenCalledTimes(1)
      expect(second.registerTool).not.toHaveBeenCalled()
    })
  })

  describe('when a provider is bonded', () => {
    it('hasProvider, getProvider and requireProvider return it', () => {
      const provider = createMockProvider()
      setProvider(provider)

      expect(hasProvider()).toBe(true)
      expect(getProvider()).toBe(provider)
      expect(requireProvider()).toBe(provider)
    })

    it('satisfies validateBonds', () => {
      setProvider(createMockProvider())
      expect(() => validateBonds()).not.toThrow()
    })

    it('replaces the previous provider when bonded again', () => {
      const first = createMockProvider()
      const second = createMockProvider()
      setProvider(first)
      setProvider(second)

      expect(requireProvider()).toBe(second)
    })

    it('registerTool, registerResource and registerPrompt go straight to the provider', () => {
      const provider = createMockProvider()
      setProvider(provider)

      registerTool(tool)
      registerResource(resource)
      registerPrompt(prompt)

      expect(provider.registerTool).toHaveBeenCalledExactlyOnceWith(tool)
      expect(provider.registerResource).toHaveBeenCalledExactlyOnceWith(resource)
      expect(provider.registerPrompt).toHaveBeenCalledExactlyOnceWith(prompt)
    })

    it('lets a registration error from the provider reach the caller', () => {
      const duplicate = new Error('Tool "echo" is already registered.')
      setProvider(
        createMockProvider({
          registerTool: vi.fn<McpProvider['registerTool']>().mockImplementation(() => {
            throw duplicate
          }),
        }),
      )

      expect(() => registerTool(tool)).toThrow(duplicate)
    })

    it('handleMcpHttpRequest passes the request and context through and returns the response', async () => {
      const provider = createMockProvider()
      setProvider(provider)
      const req: McpHttpRequest = {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
      }
      const ctx: McpRequestContext = { userId: 'user-1', tenantId: 'tenant-1', scopes: ['read'] }

      await expect(handleMcpHttpRequest(req, ctx)).resolves.toBe(ok)
      expect(provider.handleHttpRequest).toHaveBeenCalledExactlyOnceWith(req, ctx)
    })

    it('handleMcpHttpRequest works without a context', async () => {
      const provider = createMockProvider()
      setProvider(provider)
      const req: McpHttpRequest = { method: 'GET', headers: {} }

      await handleMcpHttpRequest(req)

      expect(provider.handleHttpRequest).toHaveBeenCalledExactlyOnceWith(req, undefined)
    })
  })
})

describe('@molecule/api-mcp barrel', () => {
  it('exports exactly the documented runtime surface', () => {
    expect(Object.keys(mcp).sort()).toEqual([
      'BOND_TYPE',
      'getProvider',
      'handleMcpHttpRequest',
      'hasProvider',
      'registerPrompt',
      'registerResource',
      'registerTool',
      'requireProvider',
      'setProvider',
    ])
  })
})
