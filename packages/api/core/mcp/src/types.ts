/**
 * Model Context Protocol (MCP) core types for molecule.dev.
 *
 * Provider-agnostic shapes for exposing an app's data and actions to AI
 * agents: tools (actions), resources (readable data) and prompts (reusable
 * message templates), plus the JSON-RPC 2.0 and framework-agnostic HTTP
 * envelopes a provider bond speaks.
 *
 * @module
 */

/**
 * JSON Schema object describing a tool's input parameters. MCP requires the
 * root to be an object schema; any other JSON Schema keyword may be added.
 */
export interface McpJsonSchema {
  /** Always `'object'` — tool arguments arrive as one named-argument object. */
  type: 'object'

  /** Schema of each named argument. */
  properties?: Record<string, unknown>

  /** Names of the arguments a caller must pass. */
  required?: string[]

  /** Any further JSON Schema keyword (`additionalProperties`, `description`, …). */
  [keyword: string]: unknown
}

/**
 * One block of content returned to the agent: text, a base64 image, or an
 * embedded resource.
 */
export type McpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | {
      type: 'resource'
      resource: { uri: string; mimeType?: string; text?: string; blob?: string }
    }

/**
 * What a tool handler returns.
 */
export interface McpToolResult {
  /** The content shown to the agent. */
  content: McpContentBlock[]

  /**
   * `true` when the tool ran but failed in a way the agent should react to
   * (not found, validation, business rule). Return this instead of throwing
   * for expected failures.
   */
  isError?: boolean

  /** Optional machine-readable result alongside `content`. */
  structuredContent?: Record<string, unknown>
}

/**
 * Who is calling and how — passed to every tool, resource and prompt handler.
 * Handlers MUST authorize with it: scope every query to `userId` / `tenantId`
 * and check `scopes` before destructive work.
 */
export interface McpRequestContext {
  /** The authenticated user's id, when the request was authenticated. */
  userId?: string

  /** The tenant / organization the request acts in. */
  tenantId?: string

  /** Permission scopes granted to the caller. */
  scopes?: string[]

  /** Aborts when the caller disconnects or the request is cancelled. */
  signal?: AbortSignal

  /** The request's HTTP headers (lower-cased names). */
  headers?: Record<string, string | undefined>
}

/**
 * A tool: an action an AI agent can invoke.
 */
export interface McpToolDefinition {
  /** Unique tool name the agent calls (e.g. `'create_invoice'`). */
  name: string

  /** What the tool does and when to use it — the agent reads this to choose. */
  description: string

  /** JSON Schema of the tool's arguments. */
  inputSchema: McpJsonSchema

  /** Behavior hints for the agent's host (never a security boundary). */
  annotations?: {
    /** The tool does not modify anything. */
    readOnlyHint?: boolean

    /** The tool may delete or overwrite data. */
    destructiveHint?: boolean

    /** Calling it again with the same arguments changes nothing further. */
    idempotentHint?: boolean

    /** The tool reaches systems outside the app (the web, third parties). */
    openWorldHint?: boolean
  }

  /**
   * Runs the tool. `args` come from an AI agent: treat them as untrusted
   * input. Return `{ isError: true }` for expected failures; a thrown error
   * is reported to the agent by its message only.
   */
  handler: (
    args: Record<string, unknown>,
    ctx: McpRequestContext,
  ) => Promise<McpToolResult> | McpToolResult
}

/**
 * A resource: data an AI agent can read by URI.
 */
export interface McpResourceDefinition {
  /** Unique resource URI (e.g. `'app://invoices/recent'`). */
  uri: string

  /** Short human-readable name. */
  name: string

  /** What the resource contains. */
  description?: string

  /** MIME type of the contents (e.g. `'application/json'`). */
  mimeType?: string

  /** Reads the resource: return `text` for textual data or base64 `blob` for binary. */
  read: (
    uri: string,
    ctx: McpRequestContext,
  ) => Promise<{ uri: string; mimeType?: string; text?: string; blob?: string }>
}

/**
 * A prompt: a reusable message template an agent's user can pick.
 */
export interface McpPromptDefinition {
  /** Unique prompt name. */
  name: string

  /** What the prompt is for. */
  description?: string

  /** The arguments the prompt accepts (all values are strings). */
  arguments?: Array<{ name: string; description?: string; required?: boolean }>

  /** Builds the prompt's messages from the supplied arguments. */
  get: (
    args: Record<string, string>,
    ctx: McpRequestContext,
  ) => Promise<{
    description?: string
    messages: Array<{ role: 'user' | 'assistant'; content: McpContentBlock }>
  }>
}

/**
 * How the server identifies itself to connecting agents.
 */
export interface McpServerInfo {
  /** Server name shown in the agent's host (e.g. `'acme-crm'`). */
  name: string

  /** Server version (e.g. the app's version). */
  version: string

  /** Optional guidance telling the agent how to use this server's tools. */
  instructions?: string
}

/**
 * A JSON-RPC 2.0 request, or a notification when `id` is absent.
 */
export interface McpRpcRequest {
  /** Always `'2.0'`. */
  jsonrpc: '2.0'

  /** Request id echoed in the response; absent on notifications. */
  id?: string | number

  /** The method to invoke (e.g. `'tools/call'`). */
  method: string

  /** Named parameters. */
  params?: Record<string, unknown>
}

/**
 * A JSON-RPC 2.0 error object.
 */
export interface McpRpcError {
  /** Numeric error code (e.g. `-32601` method not found). */
  code: number

  /** Short description safe to show the caller — never a stack trace. */
  message: string

  /** Optional structured detail. */
  data?: unknown
}

/**
 * A JSON-RPC 2.0 response: a `result` on success or an `error` on failure.
 * `id` is `null` only when the request's id could not be read.
 */
export type McpRpcResponse =
  | { jsonrpc: '2.0'; id: string | number | null; result: Record<string, unknown> }
  | { jsonrpc: '2.0'; id: string | number | null; error: McpRpcError }

/**
 * A framework-agnostic incoming HTTP request. Build it from Express
 * (`req.method`, `req.headers`, `req.body`), Hono (`c.req.method`,
 * `Object.fromEntries(c.req.raw.headers)`, `await c.req.text()`), Fastify or
 * NestJS.
 */
export interface McpHttpRequest {
  /** HTTP method (`POST`, `DELETE`, …), any case. */
  method: string

  /** Request headers; names are matched case-insensitively. */
  headers: Record<string, string | string[] | undefined>

  /** The body: the raw JSON text, or the value a JSON body parser produced. */
  body?: unknown
}

/**
 * A framework-agnostic HTTP response to write back: set `status`, every
 * header, and send `body` when present (no body means an empty response).
 */
export interface McpHttpResponse {
  /** HTTP status code. */
  status: number

  /** Response headers to set. */
  headers: Record<string, string>

  /** The response body (JSON text), absent for empty responses. */
  body?: string
}

/**
 * MCP server provider interface.
 *
 * All MCP provider bonds implement this: a registry of tools, resources and
 * prompts plus the JSON-RPC / HTTP entry points that serve them to agents.
 */
export interface McpProvider {
  /**
   * Registers a tool agents can call.
   *
   * @param tool - The tool definition and handler.
   */
  registerTool(tool: McpToolDefinition): void

  /**
   * Removes a registered tool.
   *
   * @param name - The tool's name.
   */
  unregisterTool(name: string): void

  /**
   * Registers a resource agents can read.
   *
   * @param resource - The resource definition and reader.
   */
  registerResource(resource: McpResourceDefinition): void

  /**
   * Removes a registered resource.
   *
   * @param uri - The resource's URI.
   */
  unregisterResource(uri: string): void

  /**
   * Registers a prompt template.
   *
   * @param prompt - The prompt definition and builder.
   */
  registerPrompt(prompt: McpPromptDefinition): void

  /**
   * Removes a registered prompt.
   *
   * @param name - The prompt's name.
   */
  unregisterPrompt(name: string): void

  /**
   * Lists registered tools without their handlers.
   *
   * @returns The tool descriptions.
   */
  listTools(): Omit<McpToolDefinition, 'handler'>[]

  /**
   * Lists registered resources without their readers.
   *
   * @returns The resource descriptions.
   */
  listResources(): Omit<McpResourceDefinition, 'read'>[]

  /**
   * Lists registered prompts without their builders.
   *
   * @returns The prompt descriptions.
   */
  listPrompts(): Omit<McpPromptDefinition, 'get'>[]

  /**
   * Handles ONE JSON-RPC 2.0 message (not a batch array). Never rejects:
   * every failure is a JSON-RPC error response.
   *
   * @param payload - The parsed JSON-RPC message.
   * @param ctx - Who is calling.
   * @returns The response, or `null` for a notification (nothing to send).
   */
  handleJsonRpc(payload: unknown, ctx?: McpRequestContext): Promise<McpRpcResponse | null>

  /**
   * Handles one HTTP request to the MCP endpoint (single messages and batch
   * arrays). Never rejects: every failure is an HTTP response.
   *
   * @param req - The incoming request.
   * @param ctx - Who is calling, when the app already authenticated the request.
   * @returns The HTTP response to write back.
   */
  handleHttpRequest(req: McpHttpRequest, ctx?: McpRequestContext): Promise<McpHttpResponse>
}
