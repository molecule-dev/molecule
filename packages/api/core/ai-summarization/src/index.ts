/**
 * AI summarization for molecule.dev: concise summaries over any bonded LLM.
 *
 * A *core* package: it defines the `AISummarizationProvider` contract, bond
 * accessors, cap validators, and the strict `summarizeStrict()` helper with
 * zero concrete LLM implementation. The batteries-included default lives in
 * `@molecule/api-ai-summarization-llm`, which composes the swappable `ai` chat
 * bond (`@molecule/api-ai`).
 *
 * @example
 * ```typescript
 * import { setProvider, summarizeStrict } from '@molecule/api-ai-summarization'
 * import { provider as llmSummarizer } from '@molecule/api-ai-summarization-llm'
 *
 * setProvider(llmSummarizer)
 *
 * const result = await summarizeStrict({
 *   text: 'Long article text to summarize.',
 *   format: 'tldr',
 *   maxWords: 25,
 *   maxCharacters: 160,
 * })
 * if (result.available) {
 *   console.log(result.summary, result.model)
 * } else {
 *   console.log('Unavailable:', result.reason)
 * }
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Strict vs best-effort:** `summarizeStrict(input, options?)` returns a
 *   discriminated `StrictSummary` (`{ available: true; summary; model?; prompt? }`
 *   or `{ available: false; reason }`) and enforces `maxWords`, `maxCharacters`
 *   (trimmed Unicode code points), `sentences`, and any caller-supplied
 *   `validateSummary` predicate uniformly on every returned value, rejecting
 *   invalid provider `withinCap: true` claims, trailing fragments, cut-off
 *   function words, policy rejections, and missing providers/keys without
 *   throwing. Pass `options.summarizers` to try an explicit ordered fallback
 *   list (never silently falling back to unconfigured vendors), `options.prompt`
 *   for safe reusable instruction/prompt ID provenance, `validateSummary` /
 *   `policyId` for caller-specific validation policies, and `input.signal` for
 *   preserved cancellation (`AbortSignal`). Direct `requireProvider().summarize(input)`
 *   remains available when a caller explicitly wants best-effort fallback output
 *   (`withinCap: false`).
 * - **Length controls:** `maxLength` is a soft word hint to the model;
 *   `maxWords`, `maxCharacters` (trimmed Unicode code points), and `sentences`
 *   (up to `N` complete sentences with no trailing fragments, defaulting to `1`
 *   for `format: 'tldr'` or when a hard cap is set) are hard ceilings enforced in
 *   code without slicing sentences mid-phrase. Effective normalized limits are
 *   echoed on `constraints` and inspectable via `resolveEffectiveConstraints()`.
 * - **Bond isolation:** this core imports `@molecule/api-ai` only as a type
 *   (`TokenUsage`), never for runtime use. `requireProvider()` throws when no
 *   provider is bonded; `summarizeStrict()` returns `{ available: false,
 *   reason: 'provider-missing' }` instead of throwing.
 * - **Caching and keyless offline reuse:** for build-time or persistent caching
 *   with strict cap revalidation on both reads and writes, use
 *   `summarizeCachedStrict()` and `createFileSummaryCache()` in
 *   `@molecule/api-ai-summarization-llm`.
 *
 * @e2e
 * Integration checklist (drive the real UI against the live preview with no
 * mocks, adapt each item to this app's actual screens/flows, and check every
 * box off one by one; a box you cannot check is an integration bug to fix,
 * not a skip):
 * - [ ] Summarizing a real long document through the app's UI returns a summary
 *   that is clearly SHORTER than the input and captures its key points, not a
 *   truncation of the first N characters, not an echo of the input, and not empty.
 *   The sandbox has a live AI provider, so this runs for real; the output is
 *   non-deterministic, so assert on behavior (shorter, main ideas present),
 *   never on an exact string.
 * - [ ] A second, different document yields a genuinely different summary rather
 *   than cached or boilerplate text, confirming each summary reflects its input.
 * - [ ] The shape/length controls change the output: a smaller `maxLength`
 *   produces a shorter summary than a larger one, and switching `format`
 *   between `'paragraph'`, `'bullets'`, and `'tldr'` visibly changes structure.
 * - [ ] Edge inputs are handled cleanly: empty or whitespace-only input returns
 *   a clear "nothing to summarize" response; very long input either summarizes
 *   or fails with a visible message, never silent truncation.
 * - [ ] A provider failure (error, rate limit, or timeout) surfaces gracefully
 *   in the UI with a readable error and no blank screen or uncaught 500.
 * - [ ] The summarize call runs server-side only: no AI key or provider secret
 *   ever appears in browser traffic or the client bundle.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './strict.js'
export * from './types.js'
