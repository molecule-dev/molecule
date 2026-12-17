/**
 * MCP and JSON-RPC 2.0 protocol constants.
 *
 * @module
 */

/** The newest MCP protocol revision this bond speaks. */
export const MCP_PROTOCOL_VERSION = '2025-03-26'

/** Every MCP protocol revision this bond accepts in `initialize`, newest first. */
export const MCP_SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = ['2025-03-26', '2024-11-05']

/** The HTTP header that carries a stateful session's id. */
export const MCP_SESSION_HEADER = 'Mcp-Session-Id'

/** JSON-RPC 2.0 error codes this bond answers with. */
export const MCP_ERROR_CODES = {
  /** The body is not valid JSON. */
  parseError: -32700,
  /** The message is not a valid JSON-RPC 2.0 request, or the HTTP request is not acceptable. */
  invalidRequest: -32600,
  /** The method does not exist. */
  methodNotFound: -32601,
  /** The method's parameters are wrong (unknown tool or prompt, bad cursor, missing argument). */
  invalidParams: -32602,
  /** A handler failed unexpectedly; details stay in the server log. */
  internalError: -32603,
  /** `resources/read` named a URI that is not registered. */
  resourceNotFound: -32002,
} as const
