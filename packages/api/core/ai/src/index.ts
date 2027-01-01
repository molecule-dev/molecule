/**
 * Model-agnostic AI chat interface for molecule.dev.
 *
 * Defines the `AIProvider` interface that bond packages (Anthropic, OpenAI, etc.)
 * implement, plus types for messages, streaming events, tool use, and token usage.
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Server-only provider keys:** call `chat()` from server code and stream results to the
 *   browser (for example via SSE). Never ship provider API keys to the frontend or call
 *   model APIs directly from the browser.
 * - **Disconnect cancellation:** pass an `AbortSignal` via `ChatParams.signal` (tied to the
 *   HTTP request `close` event) so abandoned client requests cancel upstream generation
 *   instead of continuing to generate and bill unread tokens.
 * - **Stream error vs completion:** `provider.chat(params)` always returns
 *   `AsyncIterable<ChatEvent>`. Treat `{ type: 'error' }` as terminal failure (never fall
 *   through as a partial or empty completion) and `{ type: 'done' }` as normal completion.
 * - **Usage on abort and completion:** retain the latest mid-stream `{ type: 'usage' }`
 *   snapshot and read final `{ type: 'done' }.usage` so metering captures billed tokens
 *   even when a stream terminates early without `done`, without continuing abandoned work.
 * - **Untrusted model output and server-side prompts:** keep system instructions server-side,
 *   treat model output (code, SQL, URLs, tool arguments) as untrusted input, and authorize
 *   privileged actions independently. Require auth, rate-limiting, and `maxTokens` caps.
 * - **Named provider ambiguity:** the first `setProvider(name, provider)` auto-promotes as
 *   singleton fallback, but registering a second distinct name makes `getProvider()` return
 *   `null` and `requireProvider()` throw naming `getProviderByName(name)`. Call
 *   `setProvider(provider)` (no name) to pin an explicit default.
 * - **Higher-level AI packages:** use `@molecule/api-ai-summarization` +
 *   `@molecule/api-ai-summarization-llm` for cached, length-bounded summaries, plus
 *   `@molecule/api-ai-classification` and `@molecule/api-ai-rag`.
 *
 * @example
 * ```typescript
 * import { requireProvider } from '@molecule/api-ai'
 * import type { ChatParams } from '@molecule/api-ai'
 *
 * const ai = requireProvider()
 * const params: ChatParams = {
 *   messages: [{ role: 'user', content: 'Hello!' }],
 *   stream: true,
 * }
 * let reply = ''
 * for await (const event of ai.chat(params)) {
 *   if (event.type === 'text') reply += event.content
 *   if (event.type === 'error') throw new Error(event.message)
 * }
 * console.log(reply)
 * ```
 *
 * @e2e
 * Integration checklist (drive the real UI against the live preview with no mocks, adapt
 * each item to this app's actual chat/AI screens, and check every box off one by one;
 * a box you cannot check is an integration bug to fix, not a skip). The sandbox has a live
 * AI provider bonded, so assert on structure and behavior, not exact strings:
 * - [ ] A message sent through the real chat UI returns a relevant AI reply (not an echo,
 *   hardcoded stub, or empty bubble). Ask something checkable (e.g. "What is 2 + 2?") and
 *   confirm the response contains "4".
 * - [ ] If the app streams, tokens render incrementally (text grows as `text` chunks arrive)
 *   rather than a single late blob after a long frozen spinner.
 * - [ ] Multi-turn context is preserved: a follow-up referring to the previous turn works,
 *   proving the full `messages` history is sent.
 * - [ ] A provider failure (bad/missing key, rate limit, timeout) surfaces as a graceful
 *   in-UI error message, not a crash, blank screen, stuck spinner, or unhandled 500.
 * - [ ] The provider key and provider call stay server-side only (never in browser traffic,
 *   JS bundle, or page globals), and AI routes enforce auth, rate limits, and token caps.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
