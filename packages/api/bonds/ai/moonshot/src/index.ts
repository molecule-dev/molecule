/**
 * Moonshot (Kimi) AI provider for molecule.dev.
 *
 * @example
 * ```typescript
 * // npm install @molecule/api-ai-moonshot --workspace=api
 * import { setProvider, requireProvider } from '@molecule/api-ai'
 * import { provider } from '@molecule/api-ai-moonshot'
 *
 * // Named registration — several AI providers can be bonded side by side
 * // (getProviderByName('moonshot') targets this one); the FIRST one
 * // registered also answers requireProvider() (see @molecule/api-ai).
 * setProvider('moonshot', provider) // reads MOONSHOT_API_KEY from the environment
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
 * Config: `MOONSHOT_API_KEY` (SERVER-side only) plus an optional default model id/base URL.
 * `createProvider({ rateLimitRetries: 'until-aborted' })` keeps retrying temporary
 * HTTP 429/503 responses with the same request. Each call must supply its own
 * cancellation signal. The default remains three retries; permanent errors are not retried.
 *
 * **Two request paths**: ordinary requests go to `/v1/chat/completions`. A request carrying
 * server tools (`ChatParams.serverTools`, e.g. web search) goes to Moonshot's Responses API at
 * `/v1/responses`, the only endpoint that serves its `web_search` tool, and only when the base
 * URL is one of Moonshot's official hosts; on any other base URL the server tools are dropped
 * with a warning and the request stays on chat/completions. That endpoint rejects a forced tool
 * choice, so none is sent there. Every reply that searched reports the number of searches as
 * `usage.webSearchRequests` on its `done` event.
 *
 * **Missing `MOONSHOT_API_KEY` fails fast**: the provider throws naming the exact env var on
 * first use (the exported `provider` is a lazy proxy, so this fires on the first `chat()` call,
 * not at bond/module-load time) — it never silently sends an empty key.
 *
 * **Error message disambiguation**: a plain 400 that ISN'T a context-length error (bad param,
 * malformed tool schema) gets its own non-retryable message distinct from the generic
 * "AI service error. Please try again." used for retryable failures.
 *
 * **Reasoning effort** (`KIMI_REASONING_EFFORT`, optional): when a call doesn't pass
 * `params.thinking`, the provider reads this env var — `disabled` (default) fully disables
 * thinking (fastest, least accurate); `minimal` | `low` | `medium` | `high` set the API's
 * `reasoning_effort`. Note: on kimi-k2.6 even `minimal` produces ~1000 chars of reasoning
 * per turn (~5x slower than `disabled`, but more reliable for complex multi-step tasks).
 *
 * **Reasoning depth on Kimi K3 models**: `kimi-k3`, `kimi-k3.1-pro`,
 * `kimi-k3.1-pro-highspeed` and `kimi-k3.2-flash` always think. A call's
 * `params.thinking.effort` is sent as the API's `reasoning_effort` when the model
 * accepts that level: `low` | `high` | `max` on all four, plus `medium` | `xhigh` on
 * `kimi-k3.2-flash`. Any other value is left out, so the model's own default
 * (`max`) applies.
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
