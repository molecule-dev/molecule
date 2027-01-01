/**
 * Strict AI summarization contract and cap enforcement for molecule.dev.
 *
 * Lead with `summarizeStrict()` for publication: it validates `maxWords`,
 * `maxCharacters`, `sentences`, `validateSummary`/`policyId`, and
 * `requireMetadata`, returning `{ available: true, summary, model?, prompt? }`
 * or `{ available: false, reason }`. Never fabricate local sentence-extraction
 * fallbacks when a provider fails; keep unavailable output explicit. Default
 * LLM bond: `@molecule/api-ai-summarization-llm`.
 *
 * @example
 * ```typescript
 * import { summarizeStrict } from '@molecule/api-ai-summarization'
 * import { provider as llmSummarizer } from '@molecule/api-ai-summarization-llm'
 *
 * const result = await summarizeStrict(
 *   { text: 'Long article text to summarize.', format: 'tldr', maxWords: 25, maxCharacters: 160 },
 *   {
 *     summarizers: [llmSummarizer],
 *     prompt: 'section-tldr-v1',
 *     requireMetadata: true,
 *     policyId: 'strict-v1',
 *     validateSummary: (s) => !s.includes('TBD'),
 *   },
 * )
 * if (result.available) {
 *   console.log(result.summary, result.model)
 * } else {
 *   // Keep unavailable output explicit; never fabricate local prose fallbacks.
 *   console.log('Unavailable:', result.reason)
 * }
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Strict publication (`summarizeStrict`):** returns a discriminated
 *   `StrictSummary` (`{ available: true; summary; model?; prompt?; method? }` or
 *   `{ available: false; reason }`) enforcing `maxWords`, `maxCharacters`
 *   (Unicode code points), `sentences`, `validateSummary`/`policyId`, and
 *   `requireMetadata: true` (rejecting blank or placeholder models like
 *   `'unknown'`/`'n/a'` or missing `prompt` with `'missing-metadata'`). Pass
 *   `options.summarizers` for an ordered candidate list (zero silent global
 *   fallback) and `input.signal` for immediate cancellation. Never fabricate a
 *   local sentence-extraction fallback on provider failure. Valid LLM summaries
 *   that quote source phrasing remain accepted; explicit extractive providers
 *   may tag `method: 'extractive'` distinctly from abstractive summaries.
 * - **Best-effort mode:** direct `requireProvider().summarize(input)` remains
 *   available when a caller explicitly wants best-effort fallback output
 *   (`withinCap: false`).
 * - **Length controls:** `maxLength` is a soft word hint; `maxWords`,
 *   `maxCharacters`, and `sentences` (default `1` for `'tldr'` or hard caps)
 *   are enforced in code without mid-phrase slicing and echoed on `constraints`.
 * - **Bond isolation & caching:** imports `@molecule/api-ai` only as a type.
 *   `requireProvider()` throws when unbonded; `summarizeStrict()` returns
 *   `{ available: false, reason: 'provider-missing' }`. For persistent caching,
 *   provider decoration, and publication batches, use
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
