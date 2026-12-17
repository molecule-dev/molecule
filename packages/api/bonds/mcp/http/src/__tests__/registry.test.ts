/**
 * Registration rules, option checks, the package's public exports, and the
 * bond working end to end through `@molecule/api-mcp`.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

import {
  handleMcpHttpRequest,
  type McpPromptDefinition,
  type McpResourceDefinition,
  type McpToolDefinition,
  registerTool,
  setProvider,
} from '@molecule/api-mcp'
import { getSecretDefinition } from '@molecule/api-secrets'

import * as pkg from '../index.js'
import { createProvider } from '../provider.js'
import { bodyOf, CLIENT_HEADERS, request, resultOf } from './helpers.js'

const tool = (overrides: Partial<McpToolDefinition> = {}): McpToolDefinition => ({
  name: 'list_invoices',
  description: 'Lists the invoices of the caller.',
  inputSchema: { type: 'object', properties: {} },
  handler: () => ({ content: [] }),
  ...overrides,
})

const resource = (overrides: Partial<McpResourceDefinition> = {}): McpResourceDefinition => ({
  uri: 'app://invoices',
  name: 'Invoices',
  read: async (uri) => ({ uri, text: '[]' }),
  ...overrides,
})

const prompt = (overrides: Partial<McpPromptDefinition> = {}): McpPromptDefinition => ({
  name: 'summarize',
  get: async () => ({ messages: [] }),
  ...overrides,
})

describe('tool registration', () => {
  it('registers, lists and unregisters a tool', () => {
    const mcp = createProvider()

    mcp.registerTool(tool({ annotations: { destructiveHint: false } }))
    expect(mcp.listTools()).toEqual([
      {
        name: 'list_invoices',
        description: 'Lists the invoices of the caller.',
        inputSchema: { type: 'object', properties: {} },
        annotations: { destructiveHint: false },
      },
    ])

    mcp.unregisterTool('list_invoices')
    expect(mcp.listTools()).toEqual([])
  })

  it('ignores unregistering a name that was never registered', () => {
    const mcp = createProvider()

    expect(() => mcp.unregisterTool('ghost')).not.toThrow()
  })

  it('lets a tool be registered again after it was unregistered', () => {
    const mcp = createProvider()
    mcp.registerTool(tool())
    mcp.unregisterTool('list_invoices')

    expect(() => mcp.registerTool(tool({ description: 'Second version.' }))).not.toThrow()
    expect(mcp.listTools()[0].description).toBe('Second version.')
  })

  it('refuses a duplicate tool name', () => {
    const mcp = createProvider()
    mcp.registerTool(tool())

    expect(() => mcp.registerTool(tool())).toThrow(
      'MCP tool "list_invoices" is already registered. Give it a unique name or unregister the old one first.',
    )
  })

  it.each([['invoices.list'], ['list invoices'], ['a'.repeat(65)], ['wörk'], ['']])(
    'refuses the tool name %j',
    (name) => {
      expect(() => createProvider().registerTool(tool({ name }))).toThrow(TypeError)
    },
  )

  it('accepts names of letters, digits, underscores and hyphens up to 64 characters', () => {
    const mcp = createProvider()

    mcp.registerTool(tool({ name: 'Get-Invoice_2' }))
    mcp.registerTool(tool({ name: 'x'.repeat(64) }))

    expect(mcp.listTools()).toHaveLength(2)
  })

  it('refuses a blank description', () => {
    expect(() => createProvider().registerTool(tool({ description: '  ' }))).toThrow(
      'MCP tool "list_invoices" "description" must be a non-empty string.',
    )
  })

  it('refuses an input schema that is not an object schema', () => {
    const notObject = JSON.parse('{"type":"string"}')

    expect(() => createProvider().registerTool(tool({ inputSchema: notObject }))).toThrow(
      /needs an inputSchema whose type is "object"/,
    )
  })

  it('refuses a tool without a handler', () => {
    const handlerless = JSON.parse(
      '{"name":"x","description":"No handler.","inputSchema":{"type":"object"}}',
    )

    expect(() => createProvider().registerTool(handlerless)).toThrow(
      'MCP tool "x" needs a "handler" function.',
    )
  })
})

describe('resource registration', () => {
  it('registers, lists and unregisters a resource', () => {
    const mcp = createProvider()

    mcp.registerResource(resource({ description: 'All invoices.', mimeType: 'application/json' }))
    expect(mcp.listResources()).toEqual([
      {
        uri: 'app://invoices',
        name: 'Invoices',
        description: 'All invoices.',
        mimeType: 'application/json',
      },
    ])

    mcp.unregisterResource('app://invoices')
    expect(mcp.listResources()).toEqual([])
  })

  it('refuses a duplicate URI, a blank name and a missing reader', () => {
    const mcp = createProvider()
    mcp.registerResource(resource())

    expect(() => mcp.registerResource(resource())).toThrow(/already registered/)
    expect(() => mcp.registerResource(resource({ uri: 'app://b', name: '' }))).toThrow(TypeError)
    expect(() => mcp.registerResource(resource({ uri: '' }))).toThrow(TypeError)
    expect(() => mcp.registerResource(JSON.parse('{"uri":"app://c","name":"C"}'))).toThrow(
      'MCP resource "app://c" needs a "read" function.',
    )
  })
})

describe('prompt registration', () => {
  it('registers, lists and unregisters a prompt', () => {
    const mcp = createProvider()

    mcp.registerPrompt(
      prompt({ description: 'Summarizes.', arguments: [{ name: 'id', required: true }] }),
    )
    expect(mcp.listPrompts()).toEqual([
      {
        name: 'summarize',
        description: 'Summarizes.',
        arguments: [{ name: 'id', required: true }],
      },
    ])

    mcp.unregisterPrompt('summarize')
    expect(mcp.listPrompts()).toEqual([])
  })

  it('refuses a duplicate name, a blank name and a missing builder', () => {
    const mcp = createProvider()
    mcp.registerPrompt(prompt())

    expect(() => mcp.registerPrompt(prompt())).toThrow(/already registered/)
    expect(() => mcp.registerPrompt(prompt({ name: ' ' }))).toThrow(TypeError)
    expect(() => mcp.registerPrompt(JSON.parse('{"name":"p"}'))).toThrow(
      'MCP prompt "p" needs a "get" function.',
    )
  })
})

describe('createProvider options', () => {
  it.each([
    ['sessionTtlMs', { sessionTtlMs: 0 }],
    ['sessionTtlMs', { sessionTtlMs: 1.5 }],
    ['maxSessions', { maxSessions: -1 }],
    ['maxSessions', { maxSessions: Number.NaN }],
    ['maxBatchSize', { maxBatchSize: 0 }],
  ])('refuses a %s that is not a positive integer', (name, options) => {
    expect(() => createProvider(options)).toThrow(
      new RangeError(`@molecule/api-mcp-http: "${name}" must be a positive integer.`),
    )
  })

  it('keeps registries separate between providers', () => {
    const a = createProvider()
    const b = createProvider()

    a.registerTool(tool())

    expect(b.listTools()).toEqual([])
  })
})

describe('package exports', () => {
  it('exports the provider factory, a default provider and the protocol constants', () => {
    expect(pkg.createProvider).toBe(createProvider)
    expect(pkg.provider.listTools()).toEqual([])
    expect(pkg.MCP_PROTOCOL_VERSION).toBe('2025-03-26')
    expect(pkg.MCP_SUPPORTED_PROTOCOL_VERSIONS).toEqual(['2025-03-26', '2024-11-05'])
    expect(pkg.MCP_SESSION_HEADER).toBe('Mcp-Session-Id')
    expect(pkg.MCP_ERROR_CODES).toEqual({
      parseError: -32700,
      invalidRequest: -32600,
      methodNotFound: -32601,
      invalidParams: -32602,
      internalError: -32603,
      resourceNotFound: -32002,
    })
  })

  it('registers MCP_ALLOWED_ORIGINS with the secrets registry as optional', () => {
    expect(pkg.mcpHttpSecretDefinitions.map((definition) => definition.key)).toEqual([
      'MCP_ALLOWED_ORIGINS',
    ])
    expect(getSecretDefinition('MCP_ALLOWED_ORIGINS')).toMatchObject({
      key: 'MCP_ALLOWED_ORIGINS',
      required: false,
    })
  })
})

describe('bonded through @molecule/api-mcp', () => {
  it('serves tools registered before and after setProvider through handleMcpHttpRequest', async () => {
    const early = vi.fn(() => ({ content: [{ type: 'text' as const, text: 'early' }] }))
    registerTool(tool({ name: 'early_tool', handler: early }))

    setProvider(createProvider({ serverInfo: { name: 'acme-crm', version: '2.0.0' } }))
    registerTool(tool({ name: 'late_tool' }))

    const list = await handleMcpHttpRequest({
      method: 'POST',
      headers: CLIENT_HEADERS,
      body: JSON.stringify(request('tools/list')),
    })
    const names = (resultOf(bodyOf(list)).tools as { name: string }[]).map((entry) => entry.name)
    expect(names).toEqual(['early_tool', 'late_tool'])

    const call = await handleMcpHttpRequest(
      {
        method: 'POST',
        headers: CLIENT_HEADERS,
        body: JSON.stringify(request('tools/call', { name: 'early_tool' })),
      },
      { userId: 'user-1' },
    )
    expect(resultOf(bodyOf(call))).toEqual({ content: [{ type: 'text', text: 'early' }] })
    expect(early).toHaveBeenCalledWith({}, expect.objectContaining({ userId: 'user-1' }))
  })
})
