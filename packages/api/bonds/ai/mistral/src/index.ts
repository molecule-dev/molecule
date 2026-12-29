/**
 * Mistral AI provider for molecule.dev: streaming chat, tool calls, JSON output and model
 * listing over Mistral's REST API (global `fetch`, no SDK).
 *
 * `chat()` reports a Mistral failure (a rejected request, a network failure, a cut stream) as
 * an `{ type: 'error' }` event instead of throwing, so handle that event in the loop. The one
 * error it throws is a missing `MISTRAL_API_KEY`. `listModels()` throws `MistralApiError`.
 *
 * @example
 * ```typescript
 * import { requireProvider, setProvider } from '@molecule/api-ai'
 * import { provider } from '@molecule/api-ai-mistral'
 *
 * setProvider('mistral', provider) // reads MISTRAL_API_KEY on each call
 *
 * let reply = ''
 * for await (const event of requireProvider().chat({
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
 * // Structured JSON Schema output via jsonResponseFormat() and model listing:
 * // npm install @molecule/api-ai-mistral --workspace=api
 * import { requireProvider, setProvider } from '@molecule/api-ai'
 * import { jsonResponseFormat, listModels, provider } from '@molecule/api-ai-mistral'
 *
 * // Named registration — several AI providers can be bonded side by side
 * // (getProviderByName('mistral') targets this one); the FIRST one
 * // registered also answers requireProvider() (see @molecule/api-ai).
 * setProvider('mistral', provider) // reads MISTRAL_API_KEY on each call
 *
 * let reply = ''
 * for await (const event of requireProvider().chat({
 *   messages: [{ role: 'user', content: 'Hello!' }],
 * })) {
 *   if (event.type === 'text') reply += event.content // or forward the chunk to the client (SSE)
 *   if (event.type === 'error') throw new Error(event.message)
 * }
 *
 * // JSON that follows a schema: pass jsonResponseFormat() as extraBody, then parse the text.
 * let json = ''
 * for await (const event of provider.chat({
 *   messages: [{ role: 'user', content: 'Name one French painter and the year they were born.' }],
 *   extraBody: jsonResponseFormat({
 *     name: 'painter',
 *     schema: {
 *       type: 'object',
 *       properties: { name: { type: 'string' }, born: { type: 'integer' } },
 *       required: ['name', 'born'],
 *       additionalProperties: false,
 *     },
 *   }),
 * })) {
 *   if (event.type === 'text') json += event.content
 * }
 * const painter: unknown = JSON.parse(json)
 *
 * // The models this key can chat with.
 * const chatModels = (await listModels()).filter((model) => model.capabilities.chat)
 * console.log(reply, painter, chatModels.map((model) => model.id))
 * ```
 *
 * @remarks
 * Config: `MISTRAL_API_KEY` (SERVER-side only), plus optional `MISTRAL_MODEL` (default
 * `mistral-large-4`) and `MISTRAL_BASE_URL` (default `https://api.mistral.ai/v1` — keep
 * the `/v1` segment in an override, e.g. `https://api.eu.mistral.ai/v1` for EU regional
 * inference). All three are read on every call, never at import time, so bonding `provider`
 * before secrets are resolved is safe. `createProvider({ apiKey, baseUrl, modelMap, … })`
 * overrides them per instance.
 *
 * **Mistral rejects request fields it does not define (HTTP 422).** `extraBody` is merged into
 * the request body, so its keys must be Mistral's own parameters (`response_format`, `top_p`,
 * `random_seed`, `safe_prompt`, `prompt_mode`, `prompt_cache_key`, …). OpenAI-only names such
 * as `stream_options`, `user` or `max_completion_tokens` fail the request. For the same reason
 * `endUserId` and `serverTools` are not sent: Mistral's chat API has no field for them.
 *
 * **Prompt caching**: setting `cacheControl` sends an opaque, stable `prompt_cache_key`
 * derived from the conversation prefix (overridable via `extraBody.prompt_cache_key`), and
 * cached prompt tokens are reported in `usage.cacheReadInputTokens`.
 *
 * **JSON output**: `extraBody: jsonResponseFormat()` asks for any valid JSON — the prompt must
 * also tell the model to produce JSON; `jsonResponseFormat({ name, schema })` makes the reply
 * follow a JSON Schema. The JSON arrives as `text` events.
 *
 * **Differences from other providers that this bond absorbs**: `temperature` is clamped to
 * Mistral's 0–1.5 range; `toolChoice: 'required'` is sent as Mistral's `any`; tool-call ids
 * from another provider's history (`call_…`, `toolu_…`) are rewritten to the nine letters and
 * digits Mistral requires, the same way for a call and its result; `speed: 'fast'` requests
 * Mistral's priority capacity (HTTP 403 when the account has none) and the tier that served
 * the request is reported in `usage.speed`; `thinking.effort` is sent as `reasoning_effort`,
 * `ChatMessage.reasoning` on assistant history is replayed as a leading `thinking` chunk, and
 * `completion_tokens_details.reasoning_tokens` is reported in `usage.reasoningOutputTokens`.
 *
 * **Attachments**: images go to vision models, PDFs (`application/pdf` documents) are read by
 * Mistral's document understanding, and audio goes to audio-capable models; a model without
 * the capability rejects the request. Video and non-PDF documents have no Mistral content type
 * and are replaced by a short text note telling the model they were left out.
 *
 * **Retries**: a 429 or 503 is retried up to 3 times, honoring `Retry-After`; each one is
 * reported to `config.onRateLimit`, and each wait to `ChatParams.onProviderWait`.
 *
 * **Errors**: `chat()` yields `{ type: 'error', message, errorKey: 'ai.error.apiError' }` with
 * a message safe to show a user, and passes the status and Mistral's explanation to
 * `ChatParams.onProviderHttpError`. `MistralApiError` (`status`, `code`, `body`) carries no
 * `statusCode`, so a route that lets it escape answers 500 instead of echoing Mistral's status.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './constants.js'
export * from './errors.js'
export * from './models.js'
export * from './provider.js'
export * from './response-format.js'
export * from './secrets.js'
export * from './types.js'
