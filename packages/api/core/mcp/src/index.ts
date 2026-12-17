/**
 * Model Context Protocol (MCP) server core interface for molecule.dev.
 *
 * Lets an app expose its data and actions to AI agents (Claude, ChatGPT,
 * Cursor, any MCP client): **tools** are actions the agent can call,
 * **resources** are data it can read by URI, **prompts** are reusable message
 * templates. Bond a provider such as `@molecule/api-mcp-http`, register tools
 * with `registerTool()`, and route ONE endpoint (every HTTP method) to
 * `handleMcpHttpRequest()`. Every handler receives an `McpRequestContext`
 * (`userId`, `tenantId`, `scopes`) and MUST authorize with it — an MCP
 * endpoint is a second public API to the same data.
 *
 * @example
 * ```typescript
 * import { handleMcpHttpRequest, registerTool, setProvider } from '@molecule/api-mcp'
 * import { createProvider } from '@molecule/api-mcp-http'
 *
 * // Bond a provider once at startup.
 * setProvider(createProvider({ serverInfo: { name: 'acme-crm', version: '1.0.0' } }))
 *
 * // Register a tool. `args` come from an AI agent; `ctx` says who is calling.
 * registerTool({
 *   name: 'count_open_invoices',
 *   description: 'Counts the open invoices of the signed-in user.',
 *   inputSchema: { type: 'object', properties: {}, additionalProperties: false },
 *   annotations: { readOnlyHint: true },
 *   handler: async (_args, ctx) => {
 *     if (!ctx.userId) {
 *       return { content: [{ type: 'text', text: 'Sign in first.' }], isError: true }
 *     }
 *     return { content: [{ type: 'text', text: `Open invoices for ${ctx.userId}: 3` }] }
 *   },
 * })
 *
 * // In the route mounted at the MCP endpoint (all methods), pass the request
 * // through and write the response back.
 * const response = await handleMcpHttpRequest(
 *   {
 *     method: 'POST',
 *     headers: { 'content-type': 'application/json', accept: 'application/json' },
 *     body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
 *   },
 *   { userId: 'user-1' },
 * )
 * console.log(response.status, response.headers, response.body)
 * ```
 * @remarks
 * - **Handlers must authorize.** `args` are chosen by an AI agent acting for
 *   whoever holds the credential — never trust an id in `args` to belong to
 *   the caller. Scope every query by `ctx.userId` / `ctx.tenantId` exactly as
 *   the app's REST handlers do, and check `ctx.scopes` before writes. A tool
 *   that ignores `ctx` exposes every user's data to every caller.
 * - **Pass the caller in.** `ctx` is whatever the route gives
 *   `handleMcpHttpRequest(req, ctx)` (or what the bond's own `authenticate`
 *   hook returns). With neither, `ctx.userId` is `undefined` and the endpoint
 *   is anonymous.
 * - **Expected failures are returned, not thrown.** Return
 *   `{ content, isError: true }` for "not found", validation and business
 *   rule failures so the agent can correct itself. Throw only for unexpected
 *   errors; the agent then sees the error's message (never its stack).
 * - **Mount one route for every HTTP method** (`POST`, `GET`, `DELETE`) and
 *   pass the raw JSON text or the parsed JSON body. Write back exactly
 *   `status`, `headers` and `body`; a response with no `body` is empty.
 * - `registerTool` / `registerResource` / `registerPrompt` may run before
 *   `setProvider()`: they are kept and registered when the provider is bonded.
 * - `annotations` are hints for the agent's host. They do not restrict
 *   anything: a tool marked `readOnlyHint` can still write if its handler does.
 * - `handleJsonRpc` on the provider takes ONE message; batch arrays are an
 *   HTTP-level concern handled by `handleHttpRequest`.
 *
 * @e2e
 * Integration checklist — drive the real endpoint (running API, no mocks),
 * adapt each item to this app's tools, and check every box off one by one. A
 * box you can't check is an integration bug to fix — not a skip:
 * - [ ] `POST` to the MCP endpoint with `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"check","version":"1.0.0"}}}`
 *   (headers `Content-Type: application/json`, `Accept: application/json, text/event-stream`)
 *   answers 200 with the app's server name. `curl` is the client here.
 * - [ ] `tools/list` returns every tool the app registered, each with a
 *   description and an input schema.
 * - [ ] `tools/call` on a read tool, authenticated as a real user, returns
 *   that user's data — the same data the app's UI shows them.
 * - [ ] The same call WITHOUT credentials (or as a second user) returns no
 *   data belonging to the first user. If it does, the handler ignores `ctx`.
 * - [ ] `tools/call` on a write tool changes what the app's UI shows after a
 *   reload.
 * - [ ] A call with a wrong argument type is rejected with a message naming
 *   the argument, and nothing is written.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
