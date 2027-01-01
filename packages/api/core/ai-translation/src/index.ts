/**
 * AI text-translation core interface for molecule.dev.
 *
 * Defines the `AITranslationProvider` contract (translate text between
 * languages via `translate`, list supported languages, and read billing-period
 * usage) plus the accessors (`setProvider`/`getProvider`/`hasProvider`/
 * `requireProvider`). Interface-only: bond a provider package (e.g.
 * `@molecule/api-ai-translation-deepl`).
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Startup wiring and content scope:** wire via `setProvider(provider)` or
 *   `bond('ai-translation', provider)` on the server only. Use this bond for
 *   user-generated/dynamic content (app chrome stays on `t()` i18n).
 * - **Provider-flavored language codes:** populate pickers from
 *   `getSupportedLanguages('source' | 'target')` instead of hardcoded lists,
 *   pass codes verbatim, and evict rejected cached language promises on error.
 * - **Cache key dimensions:** key translation caches by `(sourceLang, targetLang,
 *   text, formality)` using a collision-safe separator or hash (e.g. SHA-256 over
 *   NUL-joined fields) so language or formality changes never collide.
 * - **Uncached-only batching and order restoration:** deduplicate inputs and pass
 *   only uncached texts in `translate({ text: batch, ... })` (at most 50 per call),
 *   verify `translations.length === batch.length`, and restore cached plus fresh
 *   results in the original input order (billing quota only for uncached chars).
 * - **Placeholders and markup:** pass interpolation tokens in `TranslateParams.protect`
 *   instead of hand-masking, and verify placeholders survive output. Output is plain
 *   text unless `tagHandling` is set; `formality` and glossaries are best-effort hints.
 * - **Error propagation:** failed provider calls throw an `Error` carrying HTTP
 *   `status` when available (e.g. DeepL 456 = quota exhausted).
 *
 * @example
 * ```typescript
 * import { setProvider, requireProvider } from '@molecule/api-ai-translation'
 * import { createProvider } from '@molecule/api-ai-translation-deepl'
 *
 * // Wire at startup. See the bond package for its config/env (e.g. DEEPL_API_KEY).
 * setProvider(createProvider())
 *
 * // Use anywhere after startup.
 * const { translations } = await requireProvider().translate({
 *   text: ['Hello world', 'Thanks for your order'],
 *   targetLang: 'DE',
 * })
 * console.log(translations[0].text, translations[0].detectedSourceLang) // 'Hallo Welt', 'EN'
 * ```
 *
 * @e2e
 * Integration checklist (drive the real UI against the live preview with no mocks, adapt
 * each item to this app's actual screens/flows, and check every box off one by one;
 * a box you cannot check is an integration bug to fix, not a skip). Output is
 * non-deterministic, so assert on language/meaning, not exact strings:
 * - [ ] Translating real text to a target language through the UI returns text in that
 *   target language (not the original echoed back or left in the source language).
 * - [ ] Switching the target language (from the picker populated by
 *   `getSupportedLanguages('target')`) re-translates the input into the newly chosen language.
 * - [ ] With `sourceLang` omitted, the provider auto-detects and returns the expected
 *   `detectedSourceLang`.
 * - [ ] Text already in the target language stays sensible (never mangled, doubled, or empty),
 *   and empty/whitespace/emoji/code inputs render cleanly without crashing.
 * - [ ] A provider failure (bad key, quota exhausted, network drop) surfaces a visible error
 *   in the UI instead of an unhandled 500 or blank result.
 * - [ ] Translation runs server-side only: no provider API key ever reaches the browser.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
