/**
 * Default (`llm`) AI summarization provider for molecule.dev.
 *
 * Turns a block of text into a concise summary over whatever LLM the app has
 * bonded. It has no vendor of its own — it composes the swappable `ai` chat
 * bond (`@molecule/api-ai`) with a summarizer system prompt built from the
 * requested format / length / focus, so swapping the LLM swaps the summarizer.
 *
 * @example
 * ```typescript
 * import { createProvider as createOpenai } from '@molecule/api-ai-openai'
 * import {
 *   createFileSummaryCache,
 *   createProvider as createSummarizer,
 *   summarizeCached,
 * } from '@molecule/api-ai-summarization-llm'
 *
 * const apiKey = process.env.OPENAI_API_KEY?.trim()
 * const baseUrl = process.env.OPENAI_BASE_URL?.trim()
 * const online = Boolean(apiKey || baseUrl)
 * const summarizer = online
 *   ? createSummarizer({
 *       aiProvider: createOpenai({ apiKey: apiKey ?? '', ...(baseUrl ? { baseUrl } : {}) }),
 *     })
 *   : undefined
 * const cache = createFileSummaryCache('.cache/summaries.json')
 * const text = 'Long section prose to summarize.'
 * const res = await summarizeCached(
 *   { text, format: 'tldr', maxWords: 25 },
 *   { cache, summarizer, offline: !online, strictCap: true },
 * )
 * cache.save()
 * ```
 *
 * @example
 * ```typescript
 * import { provider as openai } from '@molecule/api-ai-openai'
 * import { requireProvider } from '@molecule/api-ai-summarization'
 * import { provider as summarization } from '@molecule/api-ai-summarization-llm'
 * import { bond } from '@molecule/api-bond'
 *
 * // Wire any @molecule/api-ai-* chat provider, then bond the summarizer.
 * bond('ai', openai)
 * bond('ai-summarization', summarization)
 *
 * // Use anywhere after startup.
 * const { summary, usage } = await requireProvider().summarize({
 *   text: longArticle,
 *   format: 'bullets',
 *   maxLength: 60,
 *   focus: 'the financial impact',
 * })
 * ```
 *
 * @example
 * ```typescript
 * // A one-sentence TL;DR with a HARD word cap, cached across builds — e.g. a
 * // build step that summarizes each long section of each page using a locally
 * // constructed (injectable, non-global) provider so builds and tests never
 * // depend on process-wide singletons.
 * import { createProvider as createOpenai } from '@molecule/api-ai-openai'
 * import {
 *   countWords,
 *   createFileSummaryCache,
 *   createProvider as createSummarizer,
 *   summarizeCached,
 * } from '@molecule/api-ai-summarization-llm'
 *
 * // Works with cloud keys or a keyless local OpenAI-compatible server (e.g. Ollama):
 * //   baseUrl: process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434/v1', apiKey: ''
 * const apiKey = process.env.OPENAI_API_KEY?.trim()
 * const baseUrl = process.env.OPENAI_BASE_URL?.trim()
 * const model = process.env.SUMMARY_MODEL?.trim() || (apiKey ? 'gpt-4o-mini' : undefined)
 * const online = Boolean(apiKey || baseUrl)
 * const summarizer = online
 *   ? createSummarizer({
 *       aiProvider: createOpenai({ apiKey: apiKey ?? '', ...(baseUrl ? { baseUrl } : {}), defaultModel: model }),
 *       model,
 *     })
 *   : undefined
 *
 * const cache = createFileSummaryCache('.cache/summaries.json')
 * const rows: Record<string, { available: boolean; summary?: string; model?: string }> = {}
 * for (const section of sections) {
 *   if (countWords(section.prose) < 80) continue // too short to be worth a summary
 *   const r = await summarizeCached(
 *     { text: section.prose, format: 'tldr', maxWords: 25, ...(model ? { model } : {}) },
 *     { cache, summarizer, offline: !online, strictCap: true },
 *   )
 *   // Key published rows by section.id (not only r.key) if two sections can share text.
 *   rows[section.id] =
 *     r.withinCap !== false && r.summary
 *       ? { available: true, summary: r.summary, ...(r.model ? { model: r.model } : {}) }
 *       : { available: false }
 * }
 * cache.save()
 * // publish `rows` (e.g. write it next to the page as summaries.json)
 * ```
 *
 * @remarks
 * **A hard cap is enforced here, in code — do not rebuild it and never
 * truncate a summary by slicing words or clauses.** With `maxWords`
 * (and/or `sentences`, which defaults to 1 for `format: 'tldr'`) the provider
 * cleans the answer (drops "TL;DR:" labels, quotes, `<think>` blocks), keeps
 * whole sentences only, checks the cap and that the last word is not a
 * function word ("the", "and", "of"…), and asks the model again when it runs
 * long (`attempts`, default 3). It never slices a sentence and adds a full
 * stop. If every attempt runs long it returns `withinCap: false` and
 * `summarizeCached` does not store it; pass `strictCap: true` so `r.summary`
 * is cleared to `''` and callers mark the row unavailable instead of
 * publishing an over-cap sentence. Passing `onCapFailure: 'empty'` returns
 * `{ summary: '', withinCap: false, attempts, model, usage }` instead of
 * throwing when all capped attempts return zero complete sentences (for
 * example, empty reasoning replies or truncated fragments), and
 * `summarizeCached` automatically defaults `onCapFailure` to `'empty'` when
 * `strictCap: true` (unless explicitly overridden on `input`) so static builds
 * never crash on unusable completions.
 *
 * `SummarizeResult.model` records the actual model id reported by the provider
 * `done` event (`event.provider?.model`), falling back to the requested or
 * configured `model` when the provider omits it. `summarizeCached` persists
 * this resolved `model` in the cache entry even when `input.model` was omitted.
 *
 * Model quirks it already handles: it sends no `temperature` (several current
 * models reject it), and it asks for a large output budget, because a model
 * that reasons before answering can spend a small `maxTokens` entirely on
 * hidden reasoning and stream no text.
 *
 * `summarizeCached` keys by a SHA-256 of the whitespace-normalized text plus
 * every option, so an unchanged text is never re-summarized; `summaryKey(input)`
 * gives the same key without calling the model. The cache is a plain JSON file
 * written atomically (`0o600`, `{ version: 1, entries: { key: { summary, withinCap?, model? } } }`);
 * call `save()` once at the end. Commit the cache file rather than git-ignoring
 * it so clean clones and keyless offline builds or tests reproduce identical
 * summaries without network calls. Pass `{ cache, offline: true }` when no
 * provider key is configured so cached entries are still reused and only
 * uncached sections return `{ summary: '', withinCap: false }`. Always check
 * `result.withinCap !== false && result.summary` before publishing a summary as
 * available. Server-only (Node `fs`/`crypto`): run it in a build script or a server
 * route, never in client code — at build time, bond the `ai` provider inside
 * the script that summarizes, since a bundler's separate passes do not share
 * bonds set up elsewhere.
 *
 * Composes the swappable `ai` bond: an `ai` provider MUST be bonded first
 * (`bond('ai', <provider>)`) or `summarize()` throws (a missing AI provider
 * throws at `summarize()` time, not at import). Pass `provider` on the input to
 * target a specific named `ai` provider. Because it is just prompt orchestration
 * over the bonded LLM, swapping the `ai` provider swaps the model behind every
 * summary without touching call sites. `createProvider({ aiProvider, model })`
 * builds the same provider over an explicitly injected `ai` provider (how
 * molecule.dev's hosted summarization service runs it) with a default model.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './cache.js'
export * from './provider.js'
