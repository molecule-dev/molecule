/**
 * Streamable HTTP Model Context Protocol (MCP) server provider for molecule.dev.
 *
 * Serves the tools, resources and prompts registered through
 * `@molecule/api-mcp` to AI agents (Claude, ChatGPT, Cursor, any MCP client)
 * over one HTTP endpoint: JSON-RPC 2.0 on `POST`, MCP revision 2025-03-26
 * (2024-11-05 clients accepted), with no dependencies beyond Node.
 *
 * @example
 * ```typescript
 * import { handleMcpHttpRequest, registerTool, setProvider } from '@molecule/api-mcp'
 * import { createProvider } from '@molecule/api-mcp-http'
 *
 * setProvider(
 *   createProvider({
 *     serverInfo: { name: 'acme-crm', version: '1.0.0' },
 *     // Return the caller, or null to answer 401.
 *     authenticate: async (req) => {
 *       const header = req.headers['authorization']
 *       const token = typeof header === 'string' ? header.replace(/^Bearer /, '') : ''
 *       const userId = await verifyAccessToken(token) // the app's own token check
 *       return userId ? { userId } : null
 *     },
 *   }),
 * )
 *
 * registerTool({
 *   name: 'count_open_invoices',
 *   description: 'Counts the open invoices of the signed-in user.',
 *   inputSchema: { type: 'object', properties: {}, additionalProperties: false },
 *   handler: async (_args, ctx) => ({
 *     content: [{ type: 'text', text: `Open invoices for ${ctx.userId}: 3` }],
 *   }),
 * })
 *
 * // Express: mount ONE route for every method and write the response back.
 * app.all('/mcp', express.json(), async (req, res) => {
 *   const response = await handleMcpHttpRequest({
 *     method: req.method,
 *     headers: req.headers,
 *     body: req.body,
 *   })
 *   res.status(response.status).set(response.headers)
 *   if (response.body === undefined) res.end()
 *   else res.send(response.body)
 * })
 * ```
 * @remarks
 * - **Stateless by default.** Each request stands alone, which works behind
 *   any number of API instances. `sessions: true` issues an
 *   `Mcp-Session-Id` on `initialize`, requires it afterwards (400 without
 *   it, 404 once it expired, was ended with `DELETE`, or belongs to another
 *   caller), and keeps sessions in this process's memory only.
 * - **Browser origins are refused** (403) unless listed in `allowedOrigins`
 *   or `MCP_ALLOWED_ORIGINS`; this is the transport's DNS-rebinding defence.
 *   Requests with no `Origin` header (desktop and server MCP clients) pass.
 * - **Tool argument checks.** `tools/call` checks the top level of the input
 *   schema (`required`, `additionalProperties: false`, each argument's `type`
 *   and `enum`) before the handler runs, and answers a mismatch with an
 *   `isError` result naming the argument. Nested values are the handler's to
 *   check.
 * - **Errors.** A tool handler that throws becomes an `isError` result with
 *   the error's message; a resource or prompt that throws becomes JSON-RPC
 *   -32603 with the message. Stacks stay in the server log. An unknown tool
 *   or prompt is -32602, an unknown resource URI is -32002.
 * - **Registration is checked.** Duplicate names or URIs throw, and tool
 *   names must be 1-64 letters, digits, `_` or `-` (what Claude and OpenAI
 *   tool calling accept).
 * - Responses are always one JSON body: `GET` answers 405 (no SSE stream),
 *   and notifications or client responses alone answer 202 with no body.
 *   Batches (2025-03-26) are accepted up to `maxBatchSize` messages, except
 *   `initialize`, which must be sent alone.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './protocol.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
