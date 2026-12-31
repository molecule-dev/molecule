/**
 * Which paragraphs of a document an AI wrote, and the prompt and model behind each.
 *
 * Give it the document's original stable prose blocks and the explicitly
 * declared coding-agent sessions that wrote them (loaded with
 * `@molecule/api-agent-transcript-autodetect`); it returns each unit as
 * `human` or `ai`, the person's message each AI unit answered, the model that
 * wrote it, and the document's AI word share. Use
 * `createAttributionProjection()` once over original document units and store
 * auxiliary generated content (such as summaries or margin notes) separately
 * via `auxiliary` / `withAuxiliaryContent()` so authorship totals stay strictly
 * over article prose. `@molecule/api-text-provenance-overlap` is the standard
 * provider.
 *
 * @example
 * ```typescript
 * import {
 *   createAttributionProjection,
 *   withAuxiliaryContent,
 *   collectAuthorshipModels,
 *   setProvider as setAttribution,
 * } from '@molecule/api-text-provenance'
 * import { readTranscriptFiles } from '@molecule/api-agent-transcript-autodetect'
 * import { provider as overlap } from '@molecule/api-text-provenance-overlap'
 *
 * setAttribution(overlap)
 *
 * const loaded = readTranscriptFiles('./transcripts', ['session-1.md'])
 * const base = createAttributionProjection({
 *   paragraphs: ['Original article paragraph.'],
 *   sessions: loaded.map((f) => f.session),
 *   requireMetadata: true,
 * })
 * const projection = withAuxiliaryContent(base, [{ id: 'tldr', kind: 'summary', text: 'Summary.' }])
 * console.log(projection.aiShare, collectAuthorshipModels(projection))
 * ```
 *
 * @example
 * ```typescript
 * // Build-time composition: explicitly declared transcripts, stable source units,
 * // multiple model identities, and separate auxiliary summaries.
 * import {
 *   createAttributionProjection,
 *   withAuxiliaryContent,
 *   collectAuthorshipModels,
 *   setProvider as setAttribution,
 *   type AuxiliaryProvenanceInput,
 *   type DocumentAttributionProjection,
 * } from '@molecule/api-text-provenance'
 * import { setProvider as setTranscriptReader } from '@molecule/api-agent-transcript'
 * import {
 *   readTranscriptFiles,
 *   prepareTranscriptArtifacts,
 *   provider as autodetect,
 *   type PublishedTranscriptArtifact,
 * } from '@molecule/api-agent-transcript-autodetect'
 * import { provider as overlap } from '@molecule/api-text-provenance-overlap'
 *
 * setTranscriptReader(autodetect)
 * setAttribution(overlap)
 *
 * export function buildDocumentProvenance(input: {
 *   units: readonly string[]
 *   transcriptDir: string
 *   declaredFiles: readonly string[]
 *   summaries?: readonly AuxiliaryProvenanceInput[]
 * }): {
 *   projection: DocumentAttributionProjection
 *   authorshipModels: readonly string[]
 *   publishedTranscripts: readonly PublishedTranscriptArtifact[]
 * } {
 *   // 1. Load ONLY explicitly declared transcript files (never sweep disk; undeclared files stay private).
 *   const loaded = readTranscriptFiles(input.transcriptDir, input.declaredFiles)
 *   const publishedTranscripts = prepareTranscriptArtifacts(loaded)
 *
 *   // 2. Freeze authorship ONCE over original article prose units across all declared sessions/models.
 *   const base = createAttributionProjection({
 *     paragraphs: input.units,
 *     sessions: loaded.map((f) => f.session),
 *     requireMetadata: true,
 *   })
 *
 *   // 3. Attach generated summaries strictly as auxiliary content: words, aiWords, aiShare,
 *   //    prompts, units, and authorshipModels stay unchanged over article prose only.
 *   const projection = input.summaries?.length
 *     ? withAuxiliaryContent(base, input.summaries)
 *     : base
 *   return {
 *     projection,
 *     authorshipModels: collectAuthorshipModels(projection),
 *     publishedTranscripts,
 *   }
 * }
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **3-word n-gram overlap and user-overlap exclusion:** providers such as
 *   `@molecule/api-text-provenance-overlap` compare normalized 3-word sequences
 *   (`SHINGLE = 3`) from assistant replies and written files against user turns.
 *   Any word covered by a user sequence is excluded from AI credit, so headings
 *   or passages the person typed remain `'human'`.
 * - **50% paragraph threshold:** a paragraph is classified `'ai'` when
 *   `paragraph.aiWords / paragraph.words >= minAiShare` (default `0.5`) and at
 *   least one assistant turn matched; below threshold, it remains `'human'` and
 *   omits `prompt`, `model`, and `source`.
 * - **Aggregate `aiWords` vs paragraph `aiWords`:** `paragraph.aiWords` is the
 *   number of matched AI words within that paragraph (even when below threshold).
 *   Top-level `attribution.aiWords` is the sum of WHOLE `paragraph.words` across
 *   paragraphs classified `origin === 'ai'`, and `attribution.aiShare` is
 *   `words ? aiWords / words : 0`.
 * - **Immutable projection, multiple model identities, and separate auxiliary content:**
 *   derive `createAttributionProjection()` ONCE from the original document text
 *   units only. Multiple sessions and per-turn model identities are preserved on
 *   each AI unit (`unit.model`, `unit.source`), and `collectAuthorshipModels()`
 *   lists distinct authoring models over `projection.units` only. String
 *   metadata (`id`, `kind`, `prompt`, `model`) is trimmed, whitespace-only
 *   required metadata is rejected, and duplicate auxiliary `id`s throw. Store
 *   auxiliary generated content (summaries, margin notes, callouts) in
 *   `projection.auxiliary` via `auxiliary` / `withAuxiliaryContent()` /
 *   `appendAuxiliaryContent()`, which defensively clone and deep-freeze incoming
 *   mutable projections (such as JSON-restored plain objects). Auxiliary items
 *   are deeply frozen outside the document units and can NEVER alter `words`,
 *   `aiWords`, `aiShare`, `prompts`, `units`, or `collectAuthorshipModels()`.
 * - **Explicit transcript publication and safe loading:** always load declared
 *   transcript files via `readTranscriptFiles(dir, declaredFiles)` and prepare
 *   published copies via `prepareTranscriptArtifacts(loaded)` so undeclared
 *   files on disk stay private, symlinks stay contained, duplicate output names
 *   fail loudly, and missing files throw. Server-only (throws in browser
 *   bundles); run at build time and emit `provenance.json` inside staging. Do
 *   not look a span's prompt up in `prompts` by index; read `unit.prompt` and
 *   `unit.model` directly. No declared transcripts means all units are `'human'`
 *   and `aiShare` is `0`.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './projection.js'
export * from './provider.js'
export * from './types.js'
