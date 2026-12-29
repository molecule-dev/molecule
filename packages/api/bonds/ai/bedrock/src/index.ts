/**
 * Amazon Bedrock AI provider for molecule.dev: streaming chat with tool calls
 * through Bedrock's Converse and ConverseStream APIs, signed with AWS
 * Signature Version 4 over the runtime's global `fetch` — no AWS SDK.
 *
 * Set `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` (server-side only, plus
 * `AWS_SESSION_TOKEN` for temporary credentials) and bond `provider`. The IAM
 * principal needs `bedrock:InvokeModel` and
 * `bedrock:InvokeModelWithResponseStream` on the model. `chat()` reports a
 * Bedrock failure as an `error` event, so handle that event: a stream that ends
 * with `error` has no `done`. `chat()` throws only when a key is missing, the
 * region name is invalid, or the caller's own signal aborts.
 *
 * @example
 * ```typescript
 * import { requireProvider, setProvider } from '@molecule/api-ai'
 * import { provider } from '@molecule/api-ai-bedrock'
 *
 * setProvider('bedrock', provider) // reads AWS_* / BEDROCK_* env vars per request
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
 * // Regional inference profiles and tool calls via createProvider():
 * // npm install @molecule/api-ai-bedrock --workspace=api
 * import { requireProvider, setProvider } from '@molecule/api-ai'
 * import { createProvider, provider } from '@molecule/api-ai-bedrock'
 *
 * // Named registration — several AI providers can be bonded side by side
 * // (getProviderByName('bedrock') targets this one); the FIRST one
 * // registered also answers requireProvider() (see @molecule/api-ai).
 * setProvider('bedrock', provider) // reads the AWS_* / BEDROCK_* env vars on each request
 *
 * let reply = ''
 * for await (const event of requireProvider().chat({
 *   messages: [{ role: 'user', content: 'Hello!' }],
 * })) {
 *   if (event.type === 'text') reply += event.content // or forward the chunk to the client (SSE)
 *   if (event.type === 'error') throw new Error(event.message)
 * }
 *
 * // A specific region and model (an inference profile id), with a tool.
 * const regional = createProvider({ region: 'eu-west-1', defaultModel: 'eu.amazon.nova-pro-v1:0' })
 * for await (const event of regional.chat({
 *   messages: [{ role: 'user', content: 'What is the weather in Paris?' }],
 *   tools: [
 *     {
 *       name: 'get_weather',
 *       description: 'Current weather for a city',
 *       parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
 *       execute: async (input) => ({ input, forecast: 'sunny' }),
 *     },
 *   ],
 * })) {
 *   if (event.type === 'tool_use') console.log(event.name, event.input)
 *   if (event.type === 'done') console.log(event.usage.inputTokens, event.provider?.traceId)
 * }
 * console.log(reply)
 * ```
 *
 * @remarks
 * - **Zero dependencies.** Requests go to
 *   `POST https://bedrock-runtime.<region>.amazonaws.com/model/<modelId>/converse`
 *   (`/converse-stream` when streaming, the default), signed with SigV4
 *   (`AWS4-HMAC-SHA256`, service `bedrock`) by `node:crypto`. The stream's
 *   binary AWS EventStream framing is decoded in TypeScript, both CRC32
 *   checksums verified.
 * - **Configuration is lazy and env-driven**: `AWS_ACCESS_KEY_ID`,
 *   `AWS_SECRET_ACCESS_KEY` (required), `AWS_SESSION_TOKEN` (temporary
 *   credentials), `BEDROCK_REGION` then `AWS_REGION` (default `us-east-1`),
 *   `BEDROCK_MODEL` (default `amazon.nova-lite-v1:0`) and `BEDROCK_BASE_URL`
 *   (a VPC/FIPS endpoint or proxy) are read on EACH request, never at import
 *   time. `createProvider({ accessKeyId, secretAccessKey, sessionToken, region,
 *   defaultModel, baseUrl, maxTokens, temperature })` overrides them for one
 *   instance. A missing key throws the tagged config-missing error (503,
 *   `config.notConfigured`) naming it — never an opaque AWS 403.
 * - **Model ids**: pass the Bedrock id (`amazon.nova-pro-v1:0`,
 *   `mistral.mistral-large-2407-v1:0`). Many newer models can only be called
 *   through a cross-region **inference profile** — the id with a `us.`, `eu.`,
 *   `apac.` or `global.` prefix (`us.amazon.nova-premier-v1:0`) or its ARN.
 *   Calling such a model by its bare id fails with "on-demand throughput isn't
 *   supported"; the model must also be offered in the region you call.
 * - **Credentials**: never put AWS keys in the frontend. A clock more than 5
 *   minutes off fails every request with `InvalidSignatureException`. An
 *   access key passed in config uses only the config's `sessionToken`.
 * - **Errors**: `chat()` yields `{ type: 'error', message, errorKey: 'ai.error.apiError' }`
 *   for a rejection, a network failure, a mid-stream exception frame, a
 *   broken EventStream checksum, or a stream cut before `messageStop`. The
 *   message is a fixed, safe sentence — never AWS's text. Inside the bond a
 *   rejection is a `BedrockApiError` (`status`, `code` such as
 *   `ThrottlingException`, `body`), deliberately NOT tagged with
 *   `statusCode` / `errorKey`. Every failure is reported through
 *   `trackBondFailure`; `ChatParams.onProviderHttpError` receives AWS's
 *   message for your own (redacted) diagnostics.
 * - **Throttling**: a 429 or 503 is sent again up to 3 times with exponential
 *   backoff and jitter. `createProvider({ onRateLimit })` and
 *   `ChatParams.onProviderWait` hear about each one.
 * - **Tools**: function tools become `toolConfig.tools[].toolSpec`;
 *   `toolChoice: 'required'` becomes `any` and `{ type: 'tool', name }` becomes
 *   `tool` (only some models — Anthropic, Mistral Large, Amazon Nova — accept a
 *   forced choice). Keep passing `tools` on every turn of a tool loop: Bedrock
 *   rejects a history with tool calls when `toolConfig` is missing.
 *   `serverTools` are not sent.
 * - **Messages**: the system prompt and `system`-role messages go in
 *   `system`; blank text is dropped and consecutive same-role messages are
 *   merged (Converse wants alternating turns). A history that opens with an
 *   assistant message (a stored greeting) gets a neutral
 *   `(Conversation start)` user turn first, since Converse refuses a
 *   conversation that does not start with the user. Images (png/jpeg/gif/webp),
 *   documents (pdf/csv/doc/docx/xls/xlsx/html/txt/md), audio and video are sent
 *   as base64 bytes — only to models that accept that input; other media types
 *   become a text placeholder.
 * - **Reasoning**: reasoning text streams as `thinking` events. Reasoning is
 *   switched on per model with `extraBody.additionalModelRequestFields`, named
 *   exactly as that model's Bedrock parameters page says; `ChatParams.thinking`
 *   is not translated. When the model signs its reasoning, the turn's
 *   `tool_use` events carry the signature: persist it, and set the assistant
 *   message's `reasoning` to the thinking text, so the next request replays the
 *   signed reasoning the model requires.
 * - **Usage**: `inputTokens` excludes cache reads/writes, reported as
 *   `cacheReadInputTokens` / `cacheCreationInputTokens`. `cacheControl` adds a
 *   `cachePoint` after the system prompt and the tools (models with prompt
 *   caching only). `stop` sends the first 4 sequences; `speed` is ignored.
 * - **Correlation**: `endUserId` and the request id are recorded as
 *   `requestMetadata` (visible in Bedrock model invocation logs); AWS's
 *   `x-amzn-RequestId` is reported as `done.provider.traceId`. Other Converse
 *   fields (`guardrailConfig`, `performanceConfig`,
 *   `inferenceConfig.topP`, …) go through `extraBody`.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './constants.js'
export * from './errors.js'
export * from './eventstream.js'
export * from './provider.js'
export * from './request.js'
export * from './response.js'
export * from './secrets.js'
export * from './sigv4.js'
export * from './transport.js'
export * from './types.js'
