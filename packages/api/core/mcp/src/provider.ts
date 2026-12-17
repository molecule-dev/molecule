/**
 * MCP bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-mcp-http`) export a provider; the
 * application bonds it with `setProvider()` at startup, registers tools,
 * resources and prompts, and routes its MCP endpoint to
 * `handleMcpHttpRequest()`.
 *
 * @module
 */

import {
  bond,
  expectBond,
  get as bondGet,
  isBonded,
  require as bondRequire,
} from '@molecule/api-bond'

import type {
  McpHttpRequest,
  McpHttpResponse,
  McpPromptDefinition,
  McpProvider,
  McpRequestContext,
  McpResourceDefinition,
  McpToolDefinition,
} from './types.js'

/** The bond category MCP providers are registered under. */
export const BOND_TYPE = 'mcp'
expectBond(BOND_TYPE)

// Registrations made BEFORE a provider is bonded are buffered here and flushed
// by setProvider(). Feature modules register their tools as they load, which
// may be before setupBonds() runs; buffering makes registration order-
// independent instead of a boot crash that depends on import order.
const pendingTools: McpToolDefinition[] = []
const pendingResources: McpResourceDefinition[] = []
const pendingPrompts: McpPromptDefinition[] = []

/**
 * Registers an MCP provider as the active singleton and hands it every tool,
 * resource and prompt that was registered before it was bonded.
 *
 * @param provider - The MCP provider implementation to bond.
 */
export const setProvider = (provider: McpProvider): void => {
  bond(BOND_TYPE, provider)
  for (const tool of pendingTools.splice(0)) provider.registerTool(tool)
  for (const resource of pendingResources.splice(0)) provider.registerResource(resource)
  for (const prompt of pendingPrompts.splice(0)) provider.registerPrompt(prompt)
}

/**
 * Retrieves the bonded MCP provider, or `undefined` when none is bonded.
 *
 * @returns The bonded MCP provider, or `undefined`.
 */
export const getProvider = (): McpProvider | undefined => {
  return bondGet<McpProvider>(BOND_TYPE)
}

/**
 * Checks whether an MCP provider is currently bonded.
 *
 * @returns `true` if an MCP provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Retrieves the bonded MCP provider, throwing if none is bonded.
 *
 * @returns The bonded MCP provider.
 * @throws {Error} If no MCP provider has been bonded.
 */
export const requireProvider = (): McpProvider => {
  return bondRequire<McpProvider>(BOND_TYPE)
}

/**
 * Registers a tool AI agents can call. Safe to call before a provider is
 * bonded: the tool is kept and registered when `setProvider()` runs.
 *
 * @param tool - The tool definition and handler.
 */
export const registerTool = (tool: McpToolDefinition): void => {
  const provider = getProvider()
  if (provider) provider.registerTool(tool)
  else pendingTools.push(tool)
}

/**
 * Registers a resource AI agents can read. Safe to call before a provider is
 * bonded: the resource is kept and registered when `setProvider()` runs.
 *
 * @param resource - The resource definition and reader.
 */
export const registerResource = (resource: McpResourceDefinition): void => {
  const provider = getProvider()
  if (provider) provider.registerResource(resource)
  else pendingResources.push(resource)
}

/**
 * Registers a prompt template. Safe to call before a provider is bonded: the
 * prompt is kept and registered when `setProvider()` runs.
 *
 * @param prompt - The prompt definition and builder.
 */
export const registerPrompt = (prompt: McpPromptDefinition): void => {
  const provider = getProvider()
  if (provider) provider.registerPrompt(prompt)
  else pendingPrompts.push(prompt)
}

/**
 * Serves one HTTP request to the app's MCP endpoint with the bonded provider.
 * Call it from the route mounted at the endpoint (for every HTTP method) and
 * write back the returned status, headers and body.
 *
 * @param req - The incoming request (method, headers, body).
 * @param ctx - Who is calling, when the app already authenticated the request.
 * @returns The HTTP response to write back.
 * @throws {Error} If no MCP provider has been bonded.
 */
export const handleMcpHttpRequest = async (
  req: McpHttpRequest,
  ctx?: McpRequestContext,
): Promise<McpHttpResponse> => {
  return requireProvider().handleHttpRequest(req, ctx)
}
