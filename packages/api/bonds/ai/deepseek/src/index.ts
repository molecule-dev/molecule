/**
 * DeepSeek AI provider for molecule.dev.
 *
 * @example
 * ```typescript
 * // npm install @molecule/api-ai-deepseek --workspace=api
 * import { setProvider, requireProvider } from '@molecule/api-ai'
 * import { provider } from '@molecule/api-ai-deepseek'
 *
 * // Named registration — several AI providers can be bonded side by side
 * // (getProviderByName('deepseek') targets this one); the FIRST one
 * // registered also answers requireProvider() (see @molecule/api-ai).
 * setProvider('deepseek', provider) // reads DEEPSEEK_API_KEY from the environment
 *
 * let reply = ''
 * for await (const event of requireProvider().chat({
 *   messages: [{ role: 'user', content: 'Hello!' }],
 * })) {
 *   if (event.type === 'text') reply += event.content // or forward the chunk to the client (SSE)
 * }
 * ```
 *
 * @remarks
 * Config: `DEEPSEEK_API_KEY` (SERVER-side only) plus an optional default model id/base URL.
 *
 * **Web search**: pass `serverTools: [{ type: 'web_search', name: 'web_search' }]` and the
 * provider sends DeepSeek's own search tool. Each reply reports how many searches it made as
 * `usage.webSearchRequests` on its `done` event (the search itself is not billed). DeepSeek
 * allows a search beside function tools only in thinking mode, so a request that carries both
 * without thinking is sent without the search.
 *
 * **Missing `DEEPSEEK_API_KEY` fails fast**: the provider throws naming the exact env var on
 * first use (the exported `provider` is a lazy proxy, so this fires on the first `chat()` call,
 * not at bond/module-load time) — it never silently sends an empty key.
 *
 * **Error message disambiguation**: a plain 400 that ISN'T a context-length error (bad param,
 * malformed tool schema) gets its own non-retryable message distinct from the generic
 * "AI service error. Please try again." used for retryable failures.
 *
 * **A stream that opens and then produces nothing is bounded, not waited on.** DeepSeek answers
 * 200 and then keeps a stalled prefill alive with `: keep-alive` comments, so no HTTP status is
 * ever wrong and a byte-level idle timeout never sees the stall. `chat()` therefore bounds the
 * wait for the first CONTENT event (45 s, `MOL_DEEPSEEK_FIRST_TOKEN_TIMEOUT_MS`) — a window that
 * starts when the request is sent, so it also bounds an attempt whose response HEADERS never
 * arrive — and asks once more with a fresh stream; after the reply has started it bounds the
 * silence between chunks
 * instead (60 s, `MOL_DEEPSEEK_STREAM_SILENCE_TIMEOUT_MS`) and surfaces an error event, keeping
 * the partial reply. Hosts observe both through the `onStreamStall` callback.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'

import type { AIProvider } from '@molecule/api-ai'

import { createProvider } from './provider.js'

/** Lazily-initialized provider singleton. Defers creation until first use so that env vars / secrets are resolved. */
let _provider: AIProvider | null = null
/**
 * The provider implementation.
 */
export const provider: AIProvider = new Proxy({} as AIProvider, {
  get(_, prop, receiver) {
    if (!_provider) _provider = createProvider()
    return Reflect.get(_provider, prop, receiver)
  },
  // set trap: methods run with `this` bound to the proxy — without it, instance-state writes land on the dummy target and are lost (see api-push-notifications-web-push)
  set(_, prop, value) {
    if (!_provider) _provider = createProvider()
    return Reflect.set(_provider, prop, value)
  },
})
