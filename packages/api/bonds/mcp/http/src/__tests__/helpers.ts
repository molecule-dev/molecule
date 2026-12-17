/**
 * Shared request builders for the MCP Streamable HTTP tests.
 *
 * @module
 */

import { expect } from 'vitest'

import type {
  McpHttpRequest,
  McpHttpResponse,
  McpProvider,
  McpRequestContext,
  McpRpcError,
  McpRpcResponse,
} from '@molecule/api-mcp'

/** Headers a conforming Streamable HTTP client sends with every POST. */
export const CLIENT_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
}

/** A valid `initialize` request. */
export const initializeRequest = (
  id: string | number = 1,
  protocolVersion = '2025-03-26',
): Record<string, unknown> => ({
  jsonrpc: '2.0',
  id,
  method: 'initialize',
  params: {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: 'conformance-test', version: '1.0.0' },
  },
})

/** A JSON-RPC request object. */
export const request = (
  method: string,
  params?: Record<string, unknown>,
  id: string | number = 1,
): Record<string, unknown> => ({
  jsonrpc: '2.0',
  id,
  method,
  ...(params === undefined ? {} : { params }),
})

/** Builds a POST carrying `body` as raw JSON text (unless it is already a string). */
export const postRequest = (
  body: unknown,
  headers: McpHttpRequest['headers'] = {},
): McpHttpRequest => ({
  method: 'POST',
  headers: { ...CLIENT_HEADERS, ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
})

/** POSTs `body` to the provider. */
export const post = (
  provider: McpProvider,
  body: unknown,
  headers: McpHttpRequest['headers'] = {},
  ctx?: McpRequestContext,
): Promise<McpHttpResponse> => provider.handleHttpRequest(postRequest(body, headers), ctx)

/** Parses a JSON response body. */
export const bodyOf = (response: McpHttpResponse): unknown => {
  expect(response.body).toBeTypeOf('string')
  return JSON.parse(response.body ?? '')
}

/** The `result` of a successful JSON-RPC response (fails the test otherwise). */
export const resultOf = (response: McpRpcResponse | null | unknown): Record<string, unknown> => {
  expect(response).toHaveProperty('result')
  return (response as { result: Record<string, unknown> }).result
}

/** The `error` of a failed JSON-RPC response (fails the test otherwise). */
export const errorOf = (response: McpRpcResponse | null | unknown): McpRpcError => {
  expect(response).toHaveProperty('error')
  return (response as { error: McpRpcError }).error
}
