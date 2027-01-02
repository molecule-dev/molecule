/**
 * Which paragraphs of a document an AI wrote, and the prompt and model behind each.
 *
 * Call `createPublishedProvenance()` (default `mode: 'strict'`) for the frozen
 * public DTO (`spans`, `models`, `prompts`, `auxiliary`),
 * `createAttributionProjection()` for internal frozen projections (`units`), or
 * `attributeText()` for raw index-only `Attribution` (`paragraphs`). Load
 * declared transcripts via `@molecule/api-agent-transcript-autodetect`; bond
 * `@molecule/api-text-provenance-overlap` as the standard provider.
 *
 * @example
 * ```typescript
 * import { attributeText, createAttributionProjection, createPublishedProvenance, projectAuxiliarySpans, setProvider } from '@molecule/api-text-provenance'
 * import { provider as overlap } from '@molecule/api-text-provenance-overlap'
 *
 * setProvider(overlap)
 * const blocks = ['Human authored prose.']
 * const raw = attributeText({ paragraphs: blocks, sessions: [] })
 * const rawText = blocks[raw.paragraphs[0]!.index]
 * const proj = createAttributionProjection({ paragraphs: blocks, sessions: [] })
 * const pub = createPublishedProvenance({
 *   paragraphs: blocks,
 *   sessions: [],
 *   auxiliary: [{ id: 'sum-0', kind: 'summary', sectionId: 'lead', text: 'TL;DR.' }],
 * })
 * console.log(rawText, proj.units[0]!.text, pub.spans[0]!.text, projectAuxiliarySpans(pub).length)
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Return shapes:** `attributeText()` returns `Attribution` where `paragraphs[i]` has `index` only (no `.text`, no `.spans`; read `paragraphs[entry.index]`). `createAttributionProjection()` returns `DocumentAttributionProjection` (`units`, no `.spans`). `createPublishedProvenance()` returns `PublishedProvenance` (`spans`, no `.paragraphs`/`.units`, no `source`).
 * - **Strict publication:** `createPublishedProvenance()` defaults to `mode: 'strict'`, throwing `ProvenancePublicationError` on missing `prompt`/`model` or placeholder models (`'unknown'`), never downgrading to `'human'`. `mode: 'lenient'` keeps `origin: 'ai'` with unresolved fields omitted.
 * - **Auxiliary isolation:** attach generated summaries via `auxiliary` / `withPublishedAuxiliary()` and project via `projectAuxiliarySpans()` / `projectPublishedProvenance()`. Unavailable items omit from `auxiliarySpans`; `sectionId` stays distinct from `contentHash`; original `words`, `aiWords`, `aiShare`, `models`, and `prompts` never change.
 * - **Overlap & transcripts:** `@molecule/api-text-provenance-overlap` matches 3-word shingles (`SHINGLE = 3`) excluding user words (`minAiShare` default `0.5`); empty `sessions: []` reports real word counts (`aiShare: 0`). Load declared files via `readTranscriptFiles()` + `prepareTranscriptArtifacts()`; server-only.
 *
 * ### Return-Type Mapping
 *
 * | Call | Return type | Per-item field & prose access | Auxiliary & internal fields |
 * | --- | --- | --- | --- |
 * | `attributeText({ paragraphs, sessions })` | `Attribution` | `paragraphs[i]` (`ParagraphAttribution`: `index`, `origin`, `words`, `aiWords`, `prompt?`, `model?`, `source?`); no `.text` (read `paragraphs[entry.index]`), no `.units`, no `.spans` | None (`source` retained on AI entries) |
 * | `createAttributionProjection({ paragraphs, sessions, auxiliary? })` | `DocumentAttributionProjection` | `units[i]` (`DocumentAttributionUnit`: includes `.text`, `index`, `origin`, `words`, `aiWords`, `prompt?`, `model?`, `source?`); no `.spans`, no `.paragraphs` | Frozen `auxiliary: AuxiliaryProvenanceItem[]` kept separate from authorship totals; `source` retained internally |
 * | `createPublishedProvenance(...)` / `serializeAttributionProjection(...)` | `PublishedProvenance` / `StrictPublishedProvenance` | `spans[i]` (`PublishedProvenanceSpan`: includes `.text`, `index`, `origin`, `words`, `aiWords`, `prompt?`, `model?`; omitted on `origin: 'human'`, required only on `StrictPublishedProvenanceSpan` AI spans); no `.paragraphs`, no `.units`, no `source` | `version: 1`, `models`, `prompts`, and `auxiliary: PublishedAuxiliaryItem[]`; use `projectAuxiliarySpans()` / `projectPublishedProvenance()` for `auxiliarySpans` without altering authorship totals |
 *
 * @module
 */

export * from './browser-guard.js'
export * from './projection.js'
export * from './provider.js'
export * from './types.js'
