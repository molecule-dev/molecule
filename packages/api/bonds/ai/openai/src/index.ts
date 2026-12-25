/**
 * OpenAI (GPT) AI provider for molecule.dev.
 *
 * @example
 * ```typescript
 * // npm install @molecule/api-ai-openai --workspace=api
 * import { setProvider, requireProvider } from '@molecule/api-ai'
 * import { provider } from '@molecule/api-ai-openai'
 *
 * // Named registration — several AI providers can be bonded side by side
 * // (getProviderByName('openai') targets this one); the FIRST one
 * // registered also answers requireProvider() (see @molecule/api-ai).
 * setProvider('openai', provider) // reads OPENAI_API_KEY from the environment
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
 * Config: `OPENAI_API_KEY` (SERVER-side only) plus an optional default model id/base URL.
 *
 * **Endpoint**: on OpenAI's own API (`https://api.openai.com`, the default) the provider calls
 * the Responses API (`/v1/responses`); on any other `baseUrl` it calls `/v1/chat/completions`,
 * the endpoint OpenAI-compatible servers (Ollama, LM Studio, gateways) implement. Override
 * with `api: 'responses' | 'chat-completions'`. Current OpenAI reasoning models only accept
 * function tools together with reasoning on `/v1/responses` (gpt-6-astra rejects every
 * tool-carrying request on chat/completions), and only Responses carries OpenAI's server-side
 * tools (`serverTools`, e.g. `{ type: 'web_search', name: 'web_search' }`); chat/completions
 * ignores `serverTools`. `extraBody` is merged into whichever endpoint's body is sent, so its
 * keys must be that endpoint's params (e.g. `reasoning`, not `reasoning_effort`, on Responses).
 *
 * **Quota semantics**: OpenAI and Azure OpenAI hosts treat documented 429 billing, spend, and
 * quota codes as exhausted without retrying; other hosts retry them as ordinary throttling.
 * Set `quotaSemantics: 'openai'` when a proxy forwards those failures unchanged, or
 * `quotaSemantics: 'retryable'` to preserve retries on a native host with different semantics.
 *
 * **Missing `OPENAI_API_KEY` fails fast on OpenAI's own API**: on the default endpoint
 * (`https://api.openai.com`), the provider throws naming `OPENAI_API_KEY` on first use (the
 * exported `provider` is a lazy proxy, so this fires on the first `chat()` call, not at
 * bond/module-load time) and never silently sends an empty key. When a custom `baseUrl` is
 * set (`config.baseUrl` or `OPENAI_BASE_URL`, e.g. `http://localhost:11434/v1` for local
 * Ollama or LM Studio), `apiKey` is optional and the `Authorization` header is omitted when
 * no key is configured.
 *
 * **Error message disambiguation**: a plain 400 that ISN'T a context-length error (bad param,
 * malformed tool schema) gets its own non-retryable message distinct from the generic
 * "AI service error. Please try again." used for retryable failures.
 *
 * @module
 */

export * from './browser-guard.js'
export { createProvider, OpenaiAIProvider } from './provider.js'
export * from './secrets.js'
export * from './types.js'

import type { AIProvider } from '@molecule/api-ai'

import { createProvider } from './provider.js'

/** Lazily-initialized provider singleton. Defers creation until first use so env vars / secrets are resolved. */
let _provider: AIProvider | null = null
/** The provider implementation. */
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
