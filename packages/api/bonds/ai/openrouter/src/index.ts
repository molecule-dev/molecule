/**
 * OpenRouter AI provider for molecule.dev: one API key reaches hundreds of
 * models from many vendors through OpenRouter's REST API — streaming chat,
 * tool calls, model fallbacks, provider routing, cost reporting and model
 * listing, using the runtime's global `fetch` and no SDK.
 *
 * Set `OPENROUTER_API_KEY` (server-side only) and bond `provider`. `chat()`
 * reports an OpenRouter failure as an `error` event, so handle that event: a
 * stream that ends with `error` has no `done`. `chat()` throws only when
 * `OPENROUTER_API_KEY` is missing or the caller's own signal aborts.
 *
 * @example
 * ```typescript
 * import { requireProvider, setProvider } from '@molecule/api-ai'
 * import { provider } from '@molecule/api-ai-openrouter'
 *
 * setProvider('openrouter', provider) // reads OPENROUTER_API_KEY on each request
 *
 * let reply = ''
 * for await (const event of requireProvider().chat({
 *   model: 'openai/gpt-4o-mini',
 *   messages: [{ role: 'user', content: 'Hello!' }],
 * })) {
 *   if (event.type === 'text') reply += event.content
 *   if (event.type === 'error') throw new Error(event.message)
 * }
 * console.log(reply)
 * ```
 *
 * @example
 * ```typescript
 * // Fallback models, provider preferences, usage callbacks, and model listing:
 * // npm install @molecule/api-ai-openrouter --workspace=api
 * import { requireProvider, setProvider } from '@molecule/api-ai'
 * import { createProvider, listModels, provider } from '@molecule/api-ai-openrouter'
 *
 * // Named registration — several AI providers can be bonded side by side
 * // (getProviderByName('openrouter') targets this one); the FIRST one
 * // registered also answers requireProvider() (see @molecule/api-ai).
 * setProvider('openrouter', provider) // reads OPENROUTER_API_KEY on each request
 *
 * let reply = ''
 * for await (const event of requireProvider().chat({
 *   model: 'openai/gpt-4o-mini',
 *   messages: [{ role: 'user', content: 'Hello!' }],
 * })) {
 *   if (event.type === 'text') reply += event.content // or forward the chunk to the client (SSE)
 *   if (event.type === 'error') throw new Error(event.message)
 * }
 *
 * // Fallbacks, routing and cost: OpenRouter tries the next model when the
 * // first one fails, and reports what each call cost.
 * const routed = createProvider({
 *   defaultModel: 'openai/gpt-4o-mini',
 *   fallbackModels: ['mistralai/mistral-small-3.2-24b-instruct'],
 *   providerPreferences: { data_collection: 'deny', sort: 'price' },
 *   onUsage: (report) => console.log(report.model, report.cost, report.usage.outputTokens),
 * })
 * for await (const event of routed.chat({ messages: [{ role: 'user', content: 'Hi' }] })) {
 *   if (event.type === 'done') console.log(event.provider?.model) // the model that answered
 * }
 *
 * // The model ids OpenRouter serves, with prices and supported parameters.
 * const models = await listModels()
 * console.log(reply, models.filter((model) => model.supportedParameters.includes('tools')).length)
 * ```
 *
 * @remarks
 * - **Zero dependencies — talks to OpenRouter with the runtime's global `fetch`**
 *   (`POST https://openrouter.ai/api/v1/chat/completions`, `GET /models`). No
 *   OpenRouter or OpenAI SDK is installed.
 * - **Configuration is lazy and env-driven**: `OPENROUTER_API_KEY` (required),
 *   `OPENROUTER_MODEL` (default model; `openrouter/auto`, the Auto Router, when
 *   unset), `OPENROUTER_SITE_URL` / `OPENROUTER_APP_NAME` (optional, sent as the
 *   `HTTP-Referer` / `X-Title` attribution headers) and `OPENROUTER_BASE_URL`
 *   (optional, for a proxy — include the version path, e.g.
 *   `https://gateway.example.com/api/v1`) are read on EACH request, never at
 *   import time. `createProvider({ apiKey, defaultModel, siteUrl, appName, baseUrl })`
 *   overrides them for one instance. An attribution value `fetch` cannot send as
 *   a header (a line break, or a character outside Latin-1 such as CJK or an
 *   emoji) is left out with a warning rather than failing the request.
 * - **Set `OPENROUTER_MODEL` to a fixed id in production.** `openrouter/auto`
 *   picks a model per prompt and bills that model's price, so cost and behavior
 *   vary request to request.
 * - **Model ids are `vendor/model`** (`openai/gpt-4o-mini`,
 *   `meta-llama/llama-3.3-70b-instruct`); suffixes such as `:free` or `:nitro`
 *   are part of the id. Pass the id whole; read current ids from `listModels()`.
 * - **Missing `OPENROUTER_API_KEY` fails fast**: `chat()` throws a tagged
 *   config-missing error (clean 503 / `config.notConfigured`) naming the key
 *   when the stream is first read — never an opaque OpenRouter 401.
 *   `listModels()` needs no key (the endpoint is public) and sends it when set.
 * - **Errors**: `chat()` yields `{ type: 'error', message, errorKey: 'ai.error.apiError' }`
 *   for a rejection, a network failure, a stream cut short, or an error
 *   OpenRouter reports mid-stream (`finish_reason: 'error'` after the upstream
 *   failed). The message is a fixed, safe sentence — never OpenRouter's own
 *   text, which can name the credit balance or the flagged input. A 402 means
 *   the account is out of credits and is not retried; a 403 is a moderation
 *   refusal. `listModels()` throws `OpenRouterApiError` (`status`, `code`,
 *   `body` with OpenRouter's `metadata`), deliberately NOT tagged with
 *   `statusCode` / `errorKey`, so the API middleware returns its generic 500.
 *   Every failure is also reported through `trackBondFailure`.
 * - **Rate limits**: a 429 or 503 is sent again up to 3 times, waiting the
 *   `retry-after` OpenRouter names (exponential backoff otherwise). A
 *   `retry-after` over 60 seconds — a daily limit, such as the free-model quota —
 *   fails at once instead of sleeping through it. `createProvider({ onRateLimit })`
 *   and `ChatParams.onProviderWait` hear about each one.
 * - **Fallback routing**: `fallbackModels` is sent as OpenRouter's `models`
 *   list with the requested model first; the model that actually answered is
 *   reported in `done.provider.model` and is the one billed.
 *   `providerPreferences` is sent as the `provider` object (`order`,
 *   `allow_fallbacks`, `data_collection`, `only`, `ignore`, `sort`,
 *   `max_price`, …). A request's `extraBody.models` / `extraBody.provider`
 *   replace the configured ones for that request.
 * - **Cost**: `done.usage` carries tokens only. OpenRouter's billed `cost`
 *   (credits, USD), `isByok` and the upstream provider come through the
 *   `onUsage` callback, once per completed call.
 * - **Reasoning**: `thinking.effort` is sent as `reasoning.effort`; otherwise
 *   `thinking.budgetTokens` as `reasoning.max_tokens`. Reasoning text arrives as
 *   `thinking` events, and an assistant message's `reasoning` is replayed in
 *   OpenRouter's `reasoning` field so tool-call loops keep their continuity.
 * - **Tools**: function tools and `toolChoice` are supported on models whose
 *   `supportedParameters` include `tools`. `serverTools` are NOT sent (a
 *   warning is logged); OpenRouter's web search is
 *   `extraBody: { plugins: [{ id: 'web' }] }`, billed per search, which shows
 *   in the `onUsage` cost but not in `usage.webSearchRequests`.
 * - **Attachments**: images are sent as base64 data URLs, PDFs as `file` parts
 *   and WAV/MP3 audio as `input_audio` parts — each only to models that accept
 *   that input. Other document, audio and video types become a text placeholder.
 * - **Usage**: `inputTokens` excludes cached prompt tokens, reported as
 *   `cacheReadInputTokens` (and cache writes as `cacheCreationInputTokens`).
 *   `cacheControl` marks the system prompt with a `cache_control` breakpoint
 *   for providers that need one. `ChatParams.speed` is ignored, `stop` sends
 *   the first 4 sequences and `endUserId` is sent as OpenRouter's `user`.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './constants.js'
export * from './errors.js'
export * from './models.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
