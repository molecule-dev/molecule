/**
 * Groq AI provider for molecule.dev: streaming chat, tool calls, JSON mode,
 * token usage and model listing over Groq's OpenAI-compatible REST API, using
 * the runtime's global `fetch` and no SDK.
 *
 * Set `GROQ_API_KEY` (server-side only) and bond `provider`. `chat()` reports a
 * Groq failure as an `error` event, so handle that event: a stream that ends
 * with `error` has no `done`. `chat()` throws only when `GROQ_API_KEY` is
 * missing or the caller's own signal aborts.
 *
 * @example
 * ```typescript
 * // npm install @molecule/api-ai-groq --workspace=api
 * import { requireProvider, setProvider } from '@molecule/api-ai'
 * import { listModels, provider } from '@molecule/api-ai-groq'
 *
 * // Named registration — several AI providers can be bonded side by side
 * // (getProviderByName('groq') targets this one); the FIRST one registered
 * // also answers requireProvider() (see @molecule/api-ai).
 * setProvider('groq', provider) // reads GROQ_API_KEY on each request
 *
 * let reply = ''
 * for await (const event of requireProvider().chat({
 *   messages: [{ role: 'user', content: 'Hello!' }],
 * })) {
 *   if (event.type === 'text') reply += event.content // or forward the chunk to the client (SSE)
 *   if (event.type === 'error') throw new Error(event.message)
 * }
 *
 * // JSON mode: Groq's `response_format`, passed through `extraBody`.
 * let json = ''
 * for await (const event of provider.chat({
 *   system: 'Answer in JSON with the keys "city" and "country".',
 *   messages: [{ role: 'user', content: 'Where is the Eiffel Tower?' }],
 *   extraBody: { response_format: { type: 'json_object' } },
 * })) {
 *   if (event.type === 'text') json += event.content
 * }
 *
 * // The model ids this account can call.
 * const models = await listModels()
 * console.log(reply, json, models.map((model) => model.id))
 * ```
 *
 * @remarks
 * - **Zero dependencies — talks to Groq's REST API with the runtime's global
 *   `fetch`** (`POST https://api.groq.com/openai/v1/chat/completions`,
 *   `GET /models`). No Groq or OpenAI SDK is installed.
 * - **Configuration is lazy and env-driven**: `GROQ_API_KEY` (required),
 *   `GROQ_MODEL` (optional default model, `openai/gpt-oss-120b` when unset)
 *   and `GROQ_BASE_URL` (optional, for a proxy or gateway — include the version
 *   path, e.g. `https://gateway.example.com/openai/v1`) are read on EACH
 *   request, never at import time, so a key resolved into `process.env` after
 *   import is honored. `createProvider({ apiKey, defaultModel, baseUrl })`
 *   overrides them for one instance.
 * - **Missing `GROQ_API_KEY` fails fast**: `chat()` throws a tagged
 *   config-missing error (clean 503 / `config.notConfigured`) naming the key
 *   when the stream is first read, and `listModels()` rejects with the same
 *   error — never an opaque Groq 401.
 * - **Errors**: `chat()` yields `{ type: 'error', message, errorKey: 'ai.error.apiError' }`
 *   for a Groq rejection, a network failure or a stream cut short. The message
 *   is a fixed, safe sentence — never Groq's own text, which can name the
 *   account and its limits. `listModels()` throws `GroqApiError` carrying
 *   `status` (HTTP), `code` (`rate_limit_exceeded`, `model_not_found`, …) and
 *   `body`. It is deliberately NOT tagged with `statusCode` / `errorKey`, so the
 *   API middleware returns its generic 500 instead of echoing Groq's status.
 *   Every failure is also reported through `trackBondFailure`.
 * - **Rate limits**: a 429, a 503 and Groq's 498 ("flex tier at capacity") are
 *   sent again up to 3 times, waiting the `retry-after` Groq names (exponential
 *   backoff otherwise). A `retry-after` over 60 seconds — a daily limit — fails
 *   at once instead of sleeping through it. `createProvider({ onRateLimit })`
 *   and `ChatParams.onProviderWait` hear about each one.
 * - **Model ids are Groq's own and most carry a vendor prefix**
 *   (`openai/gpt-oss-120b`, `qwen/qwen3.8-27b`, `llama-3.1-8b-instant`) — pass
 *   the id whole. Groq retires models often: read the current ids from
 *   `listModels()` and set `GROQ_MODEL` rather than hardcoding one.
 * - **JSON mode** is `extraBody: { response_format: { type: 'json_object' } }`,
 *   and the prompt itself must ask for JSON or Groq rejects the request.
 *   Structured Outputs (`{ type: 'json_schema', json_schema: {...} }`, on the
 *   models that support it) cannot be streamed or combined with tools on Groq,
 *   so such a request is sent without streaming unless `stream: true` is set;
 *   the reply still arrives as `text` then `done`.
 * - **Reasoning**: `thinking.effort` is sent as `reasoning_effort`; the allowed
 *   values differ per model (`low`/`medium`/`high` on GPT-OSS) and Groq rejects
 *   any other with a 400. `thinking.budgetTokens` has no Groq equivalent and is
 *   ignored. Reasoning text arrives as `thinking` events when Groq returns it
 *   in its own field (the GPT-OSS default). Other reasoning models put it in
 *   the reply text inside `<think>` tags unless you send
 *   `extraBody: { reasoning_format: 'parsed' }` (or `'hidden'`).
 * - **Tools**: function tools and `toolChoice` are supported. `serverTools` are
 *   NOT sent (a warning is logged).
 * - **Attachments**: images are sent as base64 data URLs, which only Groq's
 *   vision models accept; documents, audio and video become a text placeholder.
 * - **Usage**: `inputTokens` excludes cached prompt tokens, which are reported
 *   as `cacheReadInputTokens` (Groq caches prompts on its own, so
 *   `cacheControl` is ignored). `ChatParams.speed` is ignored, `stop` sends the
 *   first 4 sequences and `endUserId` is sent as Groq's `user`.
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
