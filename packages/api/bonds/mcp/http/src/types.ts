/**
 * Options for the MCP Streamable HTTP provider.
 *
 * @module
 */

import type { McpHttpRequest, McpRequestContext, McpServerInfo } from '@molecule/api-mcp'

/**
 * Configuration for `createProvider()`. Every field is
 * optional; the defaults are a stateless, anonymous server that rejects
 * browser origins.
 */
export interface McpHttpOptions {
  /** How the server names itself to agents. Defaults to `molecule-mcp-server` `1.0.0`. */
  serverInfo?: McpServerInfo

  /**
   * Turns on stateful sessions: `initialize` answers with an `Mcp-Session-Id`
   * header, every later request must carry it, and `DELETE` ends it. Sessions
   * live in this process's memory, so leave this off (the default) when the
   * API runs on more than one instance.
   */
  sessions?: boolean

  /** How long an idle session lives, in milliseconds. Defaults to 30 minutes. */
  sessionTtlMs?: number

  /** Most sessions kept at once; the least recently used is dropped. Defaults to 10000. */
  maxSessions?: number

  /**
   * Browser origins allowed to call the endpoint (exact matches such as
   * `https://app.example.com`, or `'*'` for any). Requests WITHOUT an `Origin`
   * header are always allowed; a request with any other origin gets 403,
   * which is what stops DNS-rebinding attacks from a web page. Defaults to
   * the comma-separated `MCP_ALLOWED_ORIGINS` environment variable, or none.
   */
  allowedOrigins?: readonly string[]

  /**
   * Identifies the caller from the request (e.g. verify its bearer token).
   * Return the caller's context to continue or `null` to answer 401. Runs on
   * every request except a CORS preflight (`OPTIONS`); what it returns
   * reaches every tool, resource and prompt handler as `ctx`, over any
   * context the route passed. A hook that throws answers 500 and is reported
   * as `bond.failure` telemetry.
   */
  authenticate?: (req: McpHttpRequest) => Promise<McpRequestContext | null>

  /** `WWW-Authenticate` header sent with a 401. Defaults to `Bearer`. */
  wwwAuthenticate?: string

  /** Most messages accepted in one JSON-RPC batch. Defaults to 50. */
  maxBatchSize?: number
}
