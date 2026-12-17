/**
 * Streamable HTTP MCP provider: a JSON-RPC 2.0 server for tools, resources
 * and prompts, served over one HTTP endpoint (MCP revision 2025-03-26, with
 * 2024-11-05 clients accepted).
 *
 * Every response is a single JSON body (`Content-Type: application/json`);
 * the server never opens an SSE stream, so `GET` answers 405 as the
 * transport allows.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'

import { trackBondFailure } from '@molecule/api-analytics'
import { getLogger } from '@molecule/api-bond'
import type {
  McpHttpRequest,
  McpHttpResponse,
  McpJsonSchema,
  McpPromptDefinition,
  McpProvider,
  McpRequestContext,
  McpResourceDefinition,
  McpRpcResponse,
  McpServerInfo,
  McpToolDefinition,
} from '@molecule/api-mcp'

import {
  MCP_ERROR_CODES,
  MCP_PROTOCOL_VERSION,
  MCP_SESSION_HEADER,
  MCP_SUPPORTED_PROTOCOL_VERSIONS,
} from './protocol.js'
import type { McpHttpOptions } from './types.js'

const logger = getLogger()

/** The bond id reported with `bond.failure` telemetry. */
const BOND_ID = 'mcp-http'

const DEFAULT_SERVER_INFO: McpServerInfo = { name: 'molecule-mcp-server', version: '1.0.0' }
const DEFAULT_SESSION_TTL_MS = 30 * 60_000
const DEFAULT_MAX_SESSIONS = 10_000
const DEFAULT_MAX_BATCH_SIZE = 50

/** Items per `tools/list`, `resources/list` and `prompts/list` page. */
const PAGE_SIZE = 100

/** The longest handler error message passed back to the agent. */
const MAX_PUBLIC_MESSAGE_LENGTH = 2_000

/**
 * Tool names the Claude and OpenAI tool-calling APIs both accept. An MCP host
 * passes tool names through to its model, so a name outside this set is
 * rejected by the host long after registration.
 */
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

/** Request headers a browser MCP client may send (CORS preflight answer). */
const CORS_ALLOWED_HEADERS =
  'Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID'

/** A JSON-RPC failure raised inside a method; becomes an `error` response. */
class RpcFailure extends Error {
  /**
   * Creates a JSON-RPC failure.
   *
   * @param code - The JSON-RPC error code.
   * @param message - The message safe to show the caller.
   * @param data - Optional structured detail.
   */
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message)
    this.name = 'RpcFailure'
  }
}

/** One live stateful session. */
interface Session {
  /** The `userId` of the caller that opened the session. */
  userId?: string

  /** The `tenantId` of the caller that opened the session. */
  tenantId?: string

  /** When the session expires unless used again (ms since epoch). */
  expiresAt: number
}

/** The outcome of reading an HTTP body as JSON. */
type ParsedBody = { ok: true; value: unknown } | { ok: false; reason: string }

/**
 * Whether a value is a plain JSON object (not null, not an array).
 *
 * @param value - The value to check.
 * @returns `true` for a non-null, non-array object.
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Whether a value may be a JSON-RPC id in MCP (a string or a finite number; never null).
 *
 * @param value - The candidate id.
 * @returns `true` when the value is a usable id.
 */
function isValidId(value: unknown): value is string | number {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))
}

/**
 * Builds a JSON-RPC error response.
 *
 * @param id - The request id, or `null` when it could not be read.
 * @param code - The JSON-RPC error code.
 * @param message - The message safe to show the caller.
 * @param data - Optional structured detail.
 * @returns The error response.
 */
function rpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): McpRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  }
}

/**
 * The message of a thrown value that is safe to show an agent: an `Error`'s
 * own message (never its stack), or the fallback.
 *
 * @param error - The thrown value.
 * @param fallback - What to say when the value carries no usable message.
 * @returns The public message.
 */
function publicMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message.slice(0, MAX_PUBLIC_MESSAGE_LENGTH)
  }
  return fallback
}

/**
 * A tool result reporting a failure the agent should react to.
 *
 * @param text - The failure, in plain words.
 * @returns The `isError` tool result.
 */
function toolError(text: string): Record<string, unknown> {
  return { content: [{ type: 'text', text }], isError: true }
}

/**
 * Encodes a list offset as an opaque pagination cursor.
 *
 * @param offset - The index of the next page's first item.
 * @returns The cursor.
 */
function encodeCursor(offset: number): string {
  return Buffer.from(String(offset), 'utf8').toString('base64url')
}

/**
 * Slices one page out of a list, honoring the request's `cursor`.
 *
 * @param items - The full list.
 * @param cursor - The `cursor` param from the request, if any.
 * @returns The page and, when more items follow, the next cursor.
 * @throws {RpcFailure} When the cursor was not issued by this server.
 */
function paginate<T>(items: readonly T[], cursor: unknown): { page: T[]; nextCursor?: string } {
  let offset = 0
  if (cursor !== undefined) {
    const decoded =
      typeof cursor === 'string' ? Buffer.from(cursor, 'base64url').toString('utf8') : ''
    if (!/^[1-9]\d{0,15}$/.test(decoded) || encodeCursor(Number(decoded)) !== cursor) {
      throw new RpcFailure(
        MCP_ERROR_CODES.invalidParams,
        'Invalid params: "cursor" is not a cursor this server issued.',
      )
    }
    offset = Number(decoded)
  }
  const page = items.slice(offset, offset + PAGE_SIZE)
  const next = offset + PAGE_SIZE
  return next < items.length ? { page, nextCursor: encodeCursor(next) } : { page }
}

/**
 * Whether a JSON value matches a JSON Schema `type` keyword (a name or a list
 * of names). Unknown type names match, so a schema this check does not
 * understand never rejects a call.
 *
 * @param type - The schema's `type` keyword.
 * @param value - The argument value.
 * @returns `true` when the value has one of the named types.
 */
function matchesType(type: unknown, value: unknown): boolean {
  const names = Array.isArray(type) ? type : [type]
  return names.some((name) => {
    switch (name) {
      case 'string':
        return typeof value === 'string'
      case 'number':
        return typeof value === 'number' && Number.isFinite(value)
      case 'integer':
        return typeof value === 'number' && Number.isInteger(value)
      case 'boolean':
        return typeof value === 'boolean'
      case 'object':
        return isPlainObject(value)
      case 'array':
        return Array.isArray(value)
      case 'null':
        return value === null
      default:
        return true
    }
  })
}

/**
 * Describes a JSON Schema `type` keyword in words ("a string or null").
 *
 * @param type - The schema's `type` keyword.
 * @returns The description.
 */
function describeType(type: unknown): string {
  const words: Record<string, string> = {
    string: 'a string',
    number: 'a number',
    integer: 'an integer',
    boolean: 'a boolean',
    object: 'an object',
    array: 'an array',
    null: 'null',
  }
  const names = Array.isArray(type) ? type : [type]
  return names.map((name) => words[String(name)] ?? String(name)).join(' or ')
}

/**
 * Checks tool arguments against the top level of the tool's input schema:
 * `required`, `additionalProperties: false`, and each argument's `type` and
 * `enum`. Nested values are the handler's to validate.
 *
 * @param schema - The tool's input schema.
 * @param args - The arguments the agent sent.
 * @returns A sentence naming the first bad argument, or `undefined` when the arguments fit.
 */
function findArgumentProblem(
  schema: McpJsonSchema,
  args: Record<string, unknown>,
): string | undefined {
  const properties = isPlainObject(schema.properties) ? schema.properties : {}
  const required = Array.isArray(schema.required) ? schema.required : []
  for (const key of required) {
    if (typeof key === 'string' && args[key] === undefined) return `"${key}" is required.`
  }
  for (const [key, value] of Object.entries(args)) {
    const property = properties[key]
    if (!Object.hasOwn(properties, key)) {
      if (schema.additionalProperties === false) return `"${key}" is not an accepted argument.`
      continue
    }
    if (!isPlainObject(property) || value === undefined) continue
    if (property.type !== undefined && !matchesType(property.type, value)) {
      return `"${key}" must be ${describeType(property.type)}.`
    }
    if (Array.isArray(property.enum) && !property.enum.some((allowed) => allowed === value)) {
      const choices = property.enum.map((allowed) => JSON.stringify(allowed)).join(', ')
      return `"${key}" must be one of ${choices}.`
    }
  }
  return undefined
}

/**
 * Lower-cases header names and joins repeated values, as HTTP allows.
 *
 * @param headers - The raw request headers.
 * @returns The normalized headers.
 */
function normalizeHeaders(
  headers: McpHttpRequest['headers'] | undefined,
): Record<string, string | undefined> {
  const normalized: Record<string, string | undefined> = {}
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (value === undefined) continue
    normalized[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value)
  }
  return normalized
}

/**
 * Whether an `Accept` header admits a JSON response. A missing header admits
 * anything.
 *
 * @param accept - The `Accept` header.
 * @returns `true` when `application/json` is acceptable.
 */
function acceptsJson(accept: string | undefined): boolean {
  if (accept === undefined || !accept.trim()) return true
  return accept
    .split(',')
    .map((range) => range.split(';')[0].trim().toLowerCase())
    .some((range) => range === 'application/json' || range === 'application/*' || range === '*/*')
}

/**
 * Whether a `Content-Type` header names JSON.
 *
 * @param contentType - The `Content-Type` header.
 * @returns `true` for `application/json` (with any parameters).
 */
function isJsonContentType(contentType: string | undefined): boolean {
  return contentType?.split(';')[0].trim().toLowerCase() === 'application/json'
}

/**
 * Reads the request body as JSON: raw text, raw bytes, or a value a JSON body
 * parser already produced.
 *
 * @param body - The request body.
 * @returns The parsed value, or why it could not be parsed.
 */
function parseBody(body: unknown): ParsedBody {
  let text: string
  if (typeof body === 'string') text = body
  else if (body instanceof Uint8Array) text = new TextDecoder().decode(body)
  else if (body === undefined) return { ok: false, reason: 'the request has no body.' }
  else return { ok: true, value: body }
  if (!text.trim()) return { ok: false, reason: 'the request body is empty.' }
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch (_error) {
    // Intentional noop — malformed JSON is the caller's error, answered with -32700.
    return { ok: false, reason: 'the body is not valid JSON.' }
  }
}

/**
 * Normalizes an origin for comparison (lower case, no trailing slash).
 *
 * @param origin - An origin such as `https://app.example.com`.
 * @returns The normalized origin.
 */
function normalizeOrigin(origin: string): string {
  return origin.trim().toLowerCase().replace(/\/+$/, '')
}

/**
 * Builds an HTTP response carrying a JSON body.
 *
 * @param status - The HTTP status code.
 * @param body - The JSON body text.
 * @param headers - Further headers.
 * @returns The response.
 */
function jsonResponse(
  status: number,
  body: string,
  headers: Record<string, string> = {},
): McpHttpResponse {
  return { status, headers: { ...headers, 'Content-Type': 'application/json' }, body }
}

/**
 * Serializes one JSON-RPC response. A result JSON cannot encode (a BigInt, a
 * cycle) becomes an internal error for that request instead of a crash.
 *
 * @param response - The response to serialize.
 * @returns The JSON text.
 */
function serializeResponse(response: McpRpcResponse): string {
  try {
    return JSON.stringify(response)
  } catch (error) {
    logger.error('[mcp-http] a handler result could not be encoded as JSON', error)
    return JSON.stringify(
      rpcError(
        response.id,
        MCP_ERROR_CODES.internalError,
        'Internal error: the result could not be encoded as JSON.',
      ),
    )
  }
}

/**
 * Throws when a required string field of a definition is missing or blank.
 *
 * @param kind - What is being registered (`tool`, `resource`, `prompt`).
 * @param field - The field's name.
 * @param value - The field's value.
 * @throws {TypeError} When the value is not a non-empty string.
 */
function assertText(kind: string, field: string, value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError(`MCP ${kind} "${field}" must be a non-empty string.`)
  }
}

/**
 * Throws when a definition's callback is missing.
 *
 * @param label - The definition's label (`tool "x"`).
 * @param field - The callback's name.
 * @param value - The callback.
 * @throws {TypeError} When the value is not a function.
 */
function assertFunction(label: string, field: string, value: unknown): void {
  if (typeof value !== 'function') {
    throw new TypeError(`MCP ${label} needs a "${field}" function.`)
  }
}

/**
 * Throws when a numeric option is not a positive integer.
 *
 * @param name - The option's name.
 * @param value - The option's value.
 * @throws {RangeError} When the value is not a positive integer.
 */
function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`@molecule/api-mcp-http: "${name}" must be a positive integer.`)
  }
}

/**
 * Creates a Streamable HTTP MCP provider.
 *
 * @param options - Server identity, sessions, allowed origins, authentication and limits.
 * @returns The MCP provider, ready for `setProvider()` from `@molecule/api-mcp`.
 * @throws {RangeError} When a numeric option is not a positive integer.
 */
export function createProvider(options: McpHttpOptions = {}): McpProvider {
  const serverInfo = options.serverInfo ?? DEFAULT_SERVER_INFO
  const sessionsEnabled = options.sessions === true
  const sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS
  const maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS
  const maxBatchSize = options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE
  const wwwAuthenticate = options.wwwAuthenticate ?? 'Bearer'
  assertPositiveInteger('sessionTtlMs', sessionTtlMs)
  assertPositiveInteger('maxSessions', maxSessions)
  assertPositiveInteger('maxBatchSize', maxBatchSize)

  const allowedMethods = sessionsEnabled ? 'POST, DELETE, OPTIONS' : 'POST, OPTIONS'
  const tools = new Map<string, McpToolDefinition>()
  const resources = new Map<string, McpResourceDefinition>()
  const prompts = new Map<string, McpPromptDefinition>()
  const sessions = new Map<string, Session>()

  /**
   * Whether a browser origin may call the endpoint. Reads
   * `MCP_ALLOWED_ORIGINS` on each call when no `allowedOrigins` option was
   * given, so a `.env` loaded after startup still counts.
   *
   * @param origin - The request's `Origin` header.
   * @returns `true` when the origin is allowed.
   */
  function isOriginAllowed(origin: string): boolean {
    const allowed =
      options.allowedOrigins ??
      (process.env.MCP_ALLOWED_ORIGINS ?? '').split(',').filter((entry) => entry.trim())
    const wanted = normalizeOrigin(origin)
    return allowed.some((entry) => entry.trim() === '*' || normalizeOrigin(entry) === wanted)
  }

  /**
   * Finds a live session owned by the caller and extends its life.
   *
   * @param id - The `Mcp-Session-Id` header.
   * @param ctx - The caller.
   * @returns The session, or `undefined` when it is unknown, expired or someone else's.
   */
  function findSession(id: string, ctx: McpRequestContext): Session | undefined {
    const session = sessions.get(id)
    if (!session) return undefined
    const now = Date.now()
    if (session.expiresAt <= now) {
      sessions.delete(id)
      return undefined
    }
    if (session.userId !== ctx.userId || session.tenantId !== ctx.tenantId) return undefined
    sessions.delete(id)
    session.expiresAt = now + sessionTtlMs
    sessions.set(id, session)
    return session
  }

  /**
   * Opens a session for the caller, dropping expired sessions and then the
   * least recently used one when the store is full.
   *
   * @param ctx - The caller.
   * @returns The new session's id.
   */
  function openSession(ctx: McpRequestContext): string {
    const now = Date.now()
    if (sessions.size >= maxSessions) {
      for (const [id, session] of sessions) {
        if (session.expiresAt <= now) sessions.delete(id)
      }
    }
    while (sessions.size >= maxSessions) {
      const oldest = sessions.keys().next().value
      if (oldest === undefined) break
      sessions.delete(oldest)
    }
    const id = randomUUID()
    sessions.set(id, { userId: ctx.userId, tenantId: ctx.tenantId, expiresAt: now + sessionTtlMs })
    return id
  }

  /**
   * Answers `initialize`: negotiates the protocol revision and describes the server.
   *
   * @param params - The request params.
   * @returns The initialize result.
   * @throws {RpcFailure} When `protocolVersion` is missing.
   */
  function initialize(params: Record<string, unknown>): Record<string, unknown> {
    const requested = params.protocolVersion
    if (typeof requested !== 'string' || !requested) {
      throw new RpcFailure(
        MCP_ERROR_CODES.invalidParams,
        'Invalid params: "protocolVersion" must be a string.',
      )
    }
    return {
      protocolVersion: MCP_SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : MCP_PROTOCOL_VERSION,
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: false },
        prompts: { listChanged: false },
      },
      serverInfo: { name: serverInfo.name, version: serverInfo.version },
      ...(serverInfo.instructions ? { instructions: serverInfo.instructions } : {}),
    }
  }

  /**
   * Answers `tools/call`. Handler failures and arguments that do not fit the
   * input schema come back as `isError` results so the agent can correct itself.
   *
   * @param params - The request params.
   * @param ctx - The caller.
   * @returns The tool result.
   * @throws {RpcFailure} When the tool name is missing or unknown, or `arguments` is not an object.
   */
  async function callTool(
    params: Record<string, unknown>,
    ctx: McpRequestContext,
  ): Promise<Record<string, unknown>> {
    const name = params.name
    if (typeof name !== 'string' || !name) {
      throw new RpcFailure(
        MCP_ERROR_CODES.invalidParams,
        'Invalid params: "name" must be a string.',
      )
    }
    const tool = tools.get(name)
    if (!tool) throw new RpcFailure(MCP_ERROR_CODES.invalidParams, `Unknown tool: ${name}`)
    const args = params.arguments ?? {}
    if (!isPlainObject(args)) {
      throw new RpcFailure(
        MCP_ERROR_CODES.invalidParams,
        'Invalid params: "arguments" must be an object.',
      )
    }
    const problem = findArgumentProblem(tool.inputSchema, args)
    if (problem) return toolError(`Invalid arguments for tool "${name}": ${problem}`)

    let result: unknown
    try {
      result = await tool.handler(args, ctx)
    } catch (error) {
      logger.error(`[mcp-http] tool "${name}" threw`, error)
      return toolError(publicMessage(error, `Tool "${name}" failed.`))
    }
    if (!isPlainObject(result) || !Array.isArray(result.content)) {
      logger.error(`[mcp-http] tool "${name}" returned a result without a "content" array`)
      return toolError(`Tool "${name}" returned an invalid result.`)
    }
    return {
      content: result.content,
      ...(typeof result.isError === 'boolean' ? { isError: result.isError } : {}),
      ...(isPlainObject(result.structuredContent)
        ? { structuredContent: result.structuredContent }
        : {}),
    }
  }

  /**
   * Answers `resources/read`.
   *
   * @param params - The request params.
   * @param ctx - The caller.
   * @returns The resource contents.
   * @throws {RpcFailure} When the URI is missing or unknown, or the reader fails.
   */
  async function readResource(
    params: Record<string, unknown>,
    ctx: McpRequestContext,
  ): Promise<Record<string, unknown>> {
    const uri = params.uri
    if (typeof uri !== 'string' || !uri) {
      throw new RpcFailure(MCP_ERROR_CODES.invalidParams, 'Invalid params: "uri" must be a string.')
    }
    const resource = resources.get(uri)
    if (!resource) {
      throw new RpcFailure(MCP_ERROR_CODES.resourceNotFound, `Resource not found: ${uri}`, { uri })
    }
    let contents: unknown
    try {
      contents = await resource.read(uri, ctx)
    } catch (error) {
      logger.error(`[mcp-http] resource "${uri}" threw`, error)
      throw new RpcFailure(
        MCP_ERROR_CODES.internalError,
        publicMessage(error, `Reading resource ${uri} failed.`),
      )
    }
    if (
      !isPlainObject(contents) ||
      (typeof contents.text !== 'string' && typeof contents.blob !== 'string')
    ) {
      logger.error(`[mcp-http] resource "${uri}" returned neither "text" nor "blob"`)
      throw new RpcFailure(
        MCP_ERROR_CODES.internalError,
        `Resource ${uri} returned no "text" or "blob".`,
      )
    }
    const mimeType = typeof contents.mimeType === 'string' ? contents.mimeType : resource.mimeType
    return {
      contents: [
        {
          uri: typeof contents.uri === 'string' && contents.uri ? contents.uri : uri,
          ...(mimeType ? { mimeType } : {}),
          ...(typeof contents.text === 'string'
            ? { text: contents.text }
            : { blob: contents.blob }),
        },
      ],
    }
  }

  /**
   * Answers `prompts/get`.
   *
   * @param params - The request params.
   * @param ctx - The caller.
   * @returns The prompt's messages.
   * @throws {RpcFailure} When the name is unknown, an argument is missing or not a string, or the builder fails.
   */
  async function getPrompt(
    params: Record<string, unknown>,
    ctx: McpRequestContext,
  ): Promise<Record<string, unknown>> {
    const name = params.name
    if (typeof name !== 'string' || !name) {
      throw new RpcFailure(
        MCP_ERROR_CODES.invalidParams,
        'Invalid params: "name" must be a string.',
      )
    }
    const prompt = prompts.get(name)
    if (!prompt) throw new RpcFailure(MCP_ERROR_CODES.invalidParams, `Unknown prompt: ${name}`)
    const rawArgs = params.arguments ?? {}
    if (!isPlainObject(rawArgs)) {
      throw new RpcFailure(
        MCP_ERROR_CODES.invalidParams,
        'Invalid params: "arguments" must be an object.',
      )
    }
    const args: Record<string, string> = {}
    for (const [key, value] of Object.entries(rawArgs)) {
      if (typeof value !== 'string') {
        throw new RpcFailure(
          MCP_ERROR_CODES.invalidParams,
          `Invalid params: prompt argument "${key}" must be a string.`,
        )
      }
      args[key] = value
    }
    for (const argument of prompt.arguments ?? []) {
      if (argument.required && args[argument.name] === undefined) {
        throw new RpcFailure(
          MCP_ERROR_CODES.invalidParams,
          `Invalid params: prompt "${name}" needs the argument "${argument.name}".`,
        )
      }
    }
    let result: unknown
    try {
      result = await prompt.get(args, ctx)
    } catch (error) {
      logger.error(`[mcp-http] prompt "${name}" threw`, error)
      throw new RpcFailure(
        MCP_ERROR_CODES.internalError,
        publicMessage(error, `Prompt "${name}" failed.`),
      )
    }
    if (!isPlainObject(result) || !Array.isArray(result.messages)) {
      logger.error(`[mcp-http] prompt "${name}" returned a result without a "messages" array`)
      throw new RpcFailure(MCP_ERROR_CODES.internalError, `Prompt "${name}" returned no messages.`)
    }
    return {
      ...(typeof result.description === 'string' ? { description: result.description } : {}),
      messages: result.messages,
    }
  }

  /**
   * Runs one MCP method.
   *
   * @param method - The method name.
   * @param params - The request params.
   * @param ctx - The caller.
   * @returns The method's result.
   * @throws {RpcFailure} For an unknown method or bad params.
   */
  async function dispatch(
    method: string,
    params: Record<string, unknown>,
    ctx: McpRequestContext,
  ): Promise<Record<string, unknown>> {
    switch (method) {
      case 'initialize':
        return initialize(params)
      case 'ping':
        return {}
      case 'tools/list': {
        const { page, nextCursor } = paginate(mcp.listTools(), params.cursor)
        return { tools: page, ...(nextCursor ? { nextCursor } : {}) }
      }
      case 'tools/call':
        return callTool(params, ctx)
      case 'resources/list': {
        const { page, nextCursor } = paginate(mcp.listResources(), params.cursor)
        return { resources: page, ...(nextCursor ? { nextCursor } : {}) }
      }
      case 'resources/templates/list':
        paginate([], params.cursor)
        return { resourceTemplates: [] }
      case 'resources/read':
        return readResource(params, ctx)
      case 'prompts/list': {
        const { page, nextCursor } = paginate(mcp.listPrompts(), params.cursor)
        return { prompts: page, ...(nextCursor ? { nextCursor } : {}) }
      }
      case 'prompts/get':
        return getPrompt(params, ctx)
      default:
        throw new RpcFailure(MCP_ERROR_CODES.methodNotFound, `Method not found: ${method}`)
    }
  }

  /**
   * Handles one JSON-RPC message.
   *
   * @param payload - The parsed message.
   * @param ctx - The caller.
   * @param inBatch - Whether the message arrived inside a batch array.
   * @returns The response, or `null` for notifications and client responses.
   */
  async function handleMessage(
    payload: unknown,
    ctx: McpRequestContext,
    inBatch: boolean,
  ): Promise<McpRpcResponse | null> {
    if (!isPlainObject(payload)) {
      return rpcError(
        null,
        MCP_ERROR_CODES.invalidRequest,
        'Invalid Request: a JSON-RPC message must be an object.',
      )
    }
    // A response to a server-to-client request. This server sends none, so
    // there is nothing to match it to.
    if (!('method' in payload) && ('result' in payload || 'error' in payload)) return null

    const { id, method, params } = payload
    const isNotification = id === undefined
    const replyId = isValidId(id) ? id : null
    if (payload.jsonrpc !== '2.0') {
      return rpcError(
        replyId,
        MCP_ERROR_CODES.invalidRequest,
        'Invalid Request: "jsonrpc" must be "2.0".',
      )
    }
    if (!isNotification && !isValidId(id)) {
      return rpcError(
        null,
        MCP_ERROR_CODES.invalidRequest,
        'Invalid Request: "id" must be a string or a number.',
      )
    }
    if (typeof method !== 'string' || !method) {
      return rpcError(
        replyId,
        MCP_ERROR_CODES.invalidRequest,
        'Invalid Request: "method" must be a non-empty string.',
      )
    }
    // Notifications get no reply. Only `notifications/*` methods are acted on
    // (none needs work here); a request method sent without an id is ignored
    // rather than run with its result thrown away.
    if (isNotification) return null
    if (params !== undefined && !isPlainObject(params)) {
      return rpcError(
        replyId,
        MCP_ERROR_CODES.invalidParams,
        'Invalid params: "params" must be an object.',
      )
    }
    if (inBatch && method === 'initialize') {
      return rpcError(
        replyId,
        MCP_ERROR_CODES.invalidRequest,
        'Invalid Request: "initialize" must not be sent in a batch.',
      )
    }
    try {
      return { jsonrpc: '2.0', id: replyId, result: await dispatch(method, params ?? {}, ctx) }
    } catch (error) {
      if (error instanceof RpcFailure) {
        return rpcError(replyId, error.code, error.message, error.data)
      }
      throw error
    }
  }

  /**
   * Handles one JSON-RPC message and never rejects: an unexpected failure is
   * reported as `bond.failure` telemetry and answered with -32603.
   *
   * @param payload - The parsed message.
   * @param ctx - The caller.
   * @param inBatch - Whether the message arrived inside a batch array.
   * @returns The response, or `null` when nothing is sent back.
   */
  async function safeHandleMessage(
    payload: unknown,
    ctx: McpRequestContext,
    inBatch: boolean,
  ): Promise<McpRpcResponse | null> {
    try {
      return await handleMessage(payload, ctx, inBatch)
    } catch (error) {
      trackBondFailure({ bond: BOND_ID, operation: 'handleJsonRpc', error })
      logger.error('[mcp-http] unexpected failure handling a JSON-RPC message', error)
      let id: string | number | null = null
      try {
        if (isPlainObject(payload) && isValidId(payload.id)) id = payload.id
      } catch (_error) {
        // Intentional noop — an unreadable id is answered with id null, as JSON-RPC requires.
      }
      return rpcError(id, MCP_ERROR_CODES.internalError, 'Internal error')
    }
  }

  /**
   * Serves one HTTP request; {@link McpProvider.handleHttpRequest} wraps it so
   * nothing it throws escapes.
   *
   * @param req - The incoming request.
   * @param ctx - The caller, as the app's route authenticated it.
   * @returns The HTTP response.
   */
  async function serveHttp(req: McpHttpRequest, ctx: McpRequestContext): Promise<McpHttpResponse> {
    const method = typeof req.method === 'string' ? req.method.toUpperCase() : ''
    const headers = normalizeHeaders(req.headers)
    let cors: Record<string, string> = {}
    const fail = (
      status: number,
      code: number,
      message: string,
      extra: Record<string, string> = {},
    ): McpHttpResponse =>
      jsonResponse(status, JSON.stringify(rpcError(null, code, message)), { ...cors, ...extra })

    // DNS-rebinding defence: a web page may only reach the endpoint from an
    // origin the app allowed. Clients that send no Origin are not browsers.
    const origin = headers.origin
    if (origin !== undefined) {
      if (!isOriginAllowed(origin)) {
        return fail(
          403,
          MCP_ERROR_CODES.invalidRequest,
          'Forbidden: this origin may not call the MCP endpoint.',
        )
      }
      cors = {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Expose-Headers': MCP_SESSION_HEADER,
        Vary: 'Origin',
      }
    }

    if (method === 'OPTIONS') {
      return {
        status: 204,
        headers: {
          ...cors,
          Allow: allowedMethods,
          'Access-Control-Allow-Methods': allowedMethods,
          'Access-Control-Allow-Headers': CORS_ALLOWED_HEADERS,
          'Access-Control-Max-Age': '86400',
        },
      }
    }

    let caller: McpRequestContext = { headers, ...ctx }
    if (options.authenticate) {
      let authenticated: McpRequestContext | null
      try {
        authenticated = await options.authenticate(req)
      } catch (error) {
        trackBondFailure({ bond: BOND_ID, operation: 'authenticate', error })
        logger.error('[mcp-http] the authenticate hook threw', error)
        return fail(500, MCP_ERROR_CODES.internalError, 'Internal error')
      }
      if (!authenticated) {
        return fail(401, MCP_ERROR_CODES.invalidRequest, 'Unauthorized', {
          'WWW-Authenticate': wwwAuthenticate,
        })
      }
      caller = { headers, ...ctx, ...authenticated }
    }

    if (method === 'DELETE') {
      if (!sessionsEnabled) {
        return fail(
          405,
          MCP_ERROR_CODES.invalidRequest,
          'Method Not Allowed: this server keeps no sessions to end.',
          { Allow: allowedMethods },
        )
      }
      const sessionId = headers['mcp-session-id']
      if (!sessionId) {
        return fail(
          400,
          MCP_ERROR_CODES.invalidRequest,
          'Bad Request: send the Mcp-Session-Id header of the session to end.',
        )
      }
      if (!findSession(sessionId, caller)) {
        return fail(404, MCP_ERROR_CODES.invalidRequest, 'Session not found.')
      }
      sessions.delete(sessionId)
      return { status: 204, headers: { ...cors } }
    }

    if (method !== 'POST') {
      return fail(
        405,
        MCP_ERROR_CODES.invalidRequest,
        'Method Not Allowed: send JSON-RPC messages with POST.',
        { Allow: allowedMethods },
      )
    }
    if (!acceptsJson(headers.accept)) {
      return fail(
        406,
        MCP_ERROR_CODES.invalidRequest,
        'Not Acceptable: the Accept header must include application/json.',
      )
    }
    if (!isJsonContentType(headers['content-type'])) {
      return fail(
        415,
        MCP_ERROR_CODES.invalidRequest,
        'Unsupported Media Type: send the body with Content-Type: application/json.',
      )
    }

    const parsed = parseBody(req.body)
    if (!parsed.ok) return fail(400, MCP_ERROR_CODES.parseError, `Parse error: ${parsed.reason}`)
    const isBatch = Array.isArray(parsed.value)
    const messages: unknown[] = Array.isArray(parsed.value) ? parsed.value : [parsed.value]
    if (isBatch && messages.length === 0) {
      return fail(400, MCP_ERROR_CODES.invalidRequest, 'Invalid Request: the batch is empty.')
    }
    if (messages.length > maxBatchSize) {
      return fail(
        400,
        MCP_ERROR_CODES.invalidRequest,
        `Invalid Request: a batch may hold at most ${maxBatchSize} messages.`,
      )
    }

    const single = messages[0]
    const initializing =
      !isBatch && isPlainObject(single) && single.method === 'initialize' && single.id !== undefined
    if (sessionsEnabled && !initializing) {
      const sessionId = headers['mcp-session-id']
      if (!sessionId) {
        return fail(
          400,
          MCP_ERROR_CODES.invalidRequest,
          'Bad Request: the Mcp-Session-Id header is required. Send "initialize" to start a session.',
        )
      }
      if (!findSession(sessionId, caller)) {
        return fail(
          404,
          MCP_ERROR_CODES.invalidRequest,
          'Session not found: it expired or was ended. Send "initialize" to start a new session.',
        )
      }
    }

    const responses: McpRpcResponse[] = []
    for (const message of messages) {
      const response = await safeHandleMessage(message, caller, isBatch)
      if (response) responses.push(response)
    }
    if (responses.length === 0) return { status: 202, headers: { ...cors } }

    if (isBatch) {
      return jsonResponse(200, `[${responses.map(serializeResponse).join(',')}]`, cors)
    }
    const response = responses[0]
    const extra: Record<string, string> = {}
    if (sessionsEnabled && initializing && 'result' in response) {
      extra[MCP_SESSION_HEADER] = openSession(caller)
    }
    const rejected =
      'error' in response &&
      (response.error.code === MCP_ERROR_CODES.parseError ||
        response.error.code === MCP_ERROR_CODES.invalidRequest)
    return jsonResponse(rejected ? 400 : 200, serializeResponse(response), { ...cors, ...extra })
  }

  const mcp: McpProvider = {
    registerTool(tool: McpToolDefinition): void {
      assertText('tool', 'name', tool.name)
      if (!TOOL_NAME_PATTERN.test(tool.name)) {
        throw new TypeError(
          `MCP tool name "${tool.name}" is invalid: use 1-64 letters, digits, "_" or "-" ` +
            '(the names Claude and OpenAI tool calling accept).',
        )
      }
      if (tools.has(tool.name)) {
        throw new Error(
          `MCP tool "${tool.name}" is already registered. Give it a unique name or unregister the old one first.`,
        )
      }
      assertText(`tool "${tool.name}"`, 'description', tool.description)
      if (!isPlainObject(tool.inputSchema) || tool.inputSchema.type !== 'object') {
        throw new TypeError(
          `MCP tool "${tool.name}" needs an inputSchema whose type is "object" ` +
            "(use { type: 'object', properties: {} } for a tool without arguments).",
        )
      }
      assertFunction(`tool "${tool.name}"`, 'handler', tool.handler)
      tools.set(tool.name, tool)
    },

    unregisterTool(name: string): void {
      tools.delete(name)
    },

    registerResource(resource: McpResourceDefinition): void {
      assertText('resource', 'uri', resource.uri)
      if (resources.has(resource.uri)) {
        throw new Error(
          `MCP resource "${resource.uri}" is already registered. Give it a unique URI or unregister the old one first.`,
        )
      }
      assertText(`resource "${resource.uri}"`, 'name', resource.name)
      assertFunction(`resource "${resource.uri}"`, 'read', resource.read)
      resources.set(resource.uri, resource)
    },

    unregisterResource(uri: string): void {
      resources.delete(uri)
    },

    registerPrompt(prompt: McpPromptDefinition): void {
      assertText('prompt', 'name', prompt.name)
      if (prompts.has(prompt.name)) {
        throw new Error(
          `MCP prompt "${prompt.name}" is already registered. Give it a unique name or unregister the old one first.`,
        )
      }
      assertFunction(`prompt "${prompt.name}"`, 'get', prompt.get)
      prompts.set(prompt.name, prompt)
    },

    unregisterPrompt(name: string): void {
      prompts.delete(name)
    },

    listTools(): Omit<McpToolDefinition, 'handler'>[] {
      return [...tools.values()].map(({ name, description, inputSchema, annotations }) => ({
        name,
        description,
        inputSchema,
        ...(annotations ? { annotations } : {}),
      }))
    },

    listResources(): Omit<McpResourceDefinition, 'read'>[] {
      return [...resources.values()].map(({ uri, name, description, mimeType }) => ({
        uri,
        name,
        ...(description ? { description } : {}),
        ...(mimeType ? { mimeType } : {}),
      }))
    },

    listPrompts(): Omit<McpPromptDefinition, 'get'>[] {
      return [...prompts.values()].map(({ name, description, arguments: args }) => ({
        name,
        ...(description ? { description } : {}),
        ...(args ? { arguments: args } : {}),
      }))
    },

    handleJsonRpc(payload: unknown, ctx: McpRequestContext = {}): Promise<McpRpcResponse | null> {
      return safeHandleMessage(payload, ctx, false)
    },

    async handleHttpRequest(
      req: McpHttpRequest,
      ctx: McpRequestContext = {},
    ): Promise<McpHttpResponse> {
      try {
        return await serveHttp(req, ctx)
      } catch (error) {
        trackBondFailure({ bond: BOND_ID, operation: 'handleHttpRequest', error })
        logger.error('[mcp-http] unexpected failure serving an MCP request', error)
        return jsonResponse(
          500,
          JSON.stringify(rpcError(null, MCP_ERROR_CODES.internalError, 'Internal error')),
        )
      }
    },
  }

  return mcp
}

/**
 * A ready-made provider with the defaults: stateless, anonymous unless the
 * route passes a caller, browser origins from `MCP_ALLOWED_ORIGINS`.
 */
export const provider: McpProvider = createProvider()
