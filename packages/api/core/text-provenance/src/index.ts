/**
 * Which paragraphs of a document an AI wrote, and the prompt and model behind each.
 *
 * Give it the document's original stable prose blocks and the explicitly
 * declared coding-agent sessions that wrote them (loaded with
 * `@molecule/api-agent-transcript-autodetect`); it returns each unit as
 * `human` or `ai`, the person's message each AI unit answered, the model that
 * wrote it, and the document's AI word share. Use
 * `createAttributionProjection()`, `withAuxiliaryContent()`, and
 * `serializeAttributionProjection()` (or `createPublishedProvenance()`) to emit
 * a clean public JSON DTO where original authored `spans` and `models` stay
 * strictly isolated from `auxiliary` generated content (such as summaries or
 * margin notes). `@molecule/api-text-provenance-overlap` is the standard
 * provider.
 *
 * @example
 * ```typescript
 * import {
 *   createAttributionProjection,
 *   serializeAttributionProjection,
 *   setProvider as setAttribution,
 *   withAuxiliaryContent,
 * } from '@molecule/api-text-provenance'
 * import { provider as overlap } from '@molecule/api-text-provenance-overlap'
 *
 * setAttribution(overlap)
 *
 * const base = createAttributionProjection({
 *   paragraphs: ['Human authored article prose.'],
 *   sessions: [],
 * })
 * const dto = serializeAttributionProjection(
 *   withAuxiliaryContent(base, [
 *     { id: 'sum-intro', kind: 'summary', sectionId: 'intro', contentHash: 'h1', text: 'TL;DR.' },
 *   ]),
 * )
 * console.log(dto.words, dto.models, dto.auxiliary)
 * ```
 *
 * @example
 * ```typescript
 * // Build-time composition: explicitly declared transcripts, stable source units,
 * // multiple model identities, separate auxiliary summaries, and strict public DTO output.
 * import {
 *   createAttributionProjection,
 *   serializeAttributionProjection,
 *   setProvider as setAttribution,
 *   withAuxiliaryContent,
 *   type AuxiliaryProvenanceInput,
 *   type StrictPublishedProvenance,
 * } from '@molecule/api-text-provenance'
 * import { setProvider as setTranscriptReader } from '@molecule/api-agent-transcript'
 * import {
 *   prepareTranscriptArtifacts,
 *   provider as autodetect,
 *   readTranscriptFiles,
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
 *   provenance: StrictPublishedProvenance
 *   publishedTranscripts: readonly PublishedTranscriptArtifact[]
 * } {
 *   // 1. Load ONLY explicitly declared transcript files (never sweep disk; undeclared files stay private).
 *   const loaded = readTranscriptFiles(input.transcriptDir, input.declaredFiles)
 *   const publishedTranscripts = prepareTranscriptArtifacts(loaded)
 *
 *   // 2. Freeze authorship ONCE over original document prose units across all declared sessions/models.
 *   const base = createAttributionProjection({
 *     paragraphs: input.units,
 *     sessions: loaded.map((f) => f.session),
 *   })
 *
 *   // 3. Attach generated summaries strictly as auxiliary content (keeping sectionId distinct from contentHash),
 *   //    then serialize in strict mode: words, aiWords, aiShare, models, prompts, and spans cover original prose only.
 *   const projection = input.summaries?.length
 *     ? withAuxiliaryContent(base, input.summaries)
 *     : base
 *   const provenance = serializeAttributionProjection(projection, { mode: 'strict' })
 *   return { provenance, publishedTranscripts }
 * }
 * ```
 *
 * @example
 * ```typescript
 * // provenance.ts: runs in Node at build time (a build script or a Vite plugin), never in the page.
 * import { mkdirSync, writeFileSync } from 'node:fs'
 * import { dirname } from 'node:path'
 *
 * import { setProvider as setTranscriptReader } from '@molecule/api-agent-transcript'
 * import {
 *   provider as anyTranscript,
 *   readTranscriptFiles,
 * } from '@molecule/api-agent-transcript-autodetect'
 * import { attributeText, setProvider as setAttribution } from '@molecule/api-text-provenance'
 * import { provider as wordOverlap } from '@molecule/api-text-provenance-overlap'
 *
 * setTranscriptReader(anyTranscript) // reads every supported harness, plus plain Markdown chats
 * setAttribution(wordOverlap)
 *
 * // Discriminated union: every AI span carries a non-empty prompt and model.
 * export type ProvenanceSpan =
 *   { text: string; origin: 'human' } | { text: string; origin: 'ai'; prompt: string; model: string }
 *
 * // What /<slug>/provenance.json holds.
 * export interface Provenance {
 *   aiShare: number // 0..1, the share of the post's words the AI wrote
 *   words: number
 *   aiWords: number
 *   prompts: string[] // the distinct prompts behind the ai spans, in page order
 *   spans: ProvenanceSpan[]
 * }
 *
 * // Attribute one post from its parsed content blocks and its EXPLICITLY DECLARED transcript files.
 * // readTranscriptFiles() enforces symlink-safe realpath containment and fails loudly if any
 * // declared transcript file is missing or unrecognized.
 * export function postProvenance(
 *   blocks: string[],
 *   transcriptDir: string,
 *   declaredFiles: readonly string[],
 * ): Provenance {
 *   const loaded = readTranscriptFiles(transcriptDir, declaredFiles)
 *   const result = attributeText({
 *     paragraphs: blocks,
 *     sessions: loaded.map((f) => f.session),
 *   })
 *   const spans = result.paragraphs.map((p): ProvenanceSpan => {
 *     const text = blocks[p.index]
 *     if (p.origin === 'ai') {
 *       // Never silently downgrade unresolved AI attribution to human: fail loudly
 *       // so missing prompt/model metadata in a transcript is fixed before publish.
 *       if (!p.prompt || !p.model) {
 *         throw new Error(`Unresolved AI provenance for block ${p.index}: missing prompt or model`)
 *       }
 *       return { text, origin: 'ai', prompt: p.prompt, model: p.model }
 *     }
 *     return { text, origin: 'human' }
 *   })
 *   return {
 *     aiShare: result.aiShare,
 *     words: result.words,
 *     aiWords: result.aiWords,
 *     prompts: result.prompts,
 *     spans,
 *   }
 * }
 *
 * // Write provenance.json, creating its folder.
 * export function writeProvenance(outFile: string, provenance: Provenance): void {
 *   mkdirSync(dirname(outFile), { recursive: true })
 *   writeFileSync(outFile, `${JSON.stringify(provenance, null, 2)}\n`)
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
 * - **Public publication serializer (`serializeAttributionProjection`, `createPublishedProvenance`):**
 *   converts a `DocumentAttributionProjection` into a deeply frozen, JSON-safe
 *   `PublishedProvenance` DTO (`{ version: 1, words, aiWords, aiShare, models,
 *   prompts, spans, auxiliary }`) with explicit field allowlisting so internal
 *   fields such as `source` indices never leak via raw object spread. Original
 *   authored `spans` and `models` stay strictly separated from `auxiliary`
 *   items; empty `sessions: []` always reports accurate real original word
 *   counts (never `0` on non-empty prose). Auxiliary items carry distinct
 *   `sectionId` (logical anchor/section identifier) and `contentHash`
 *   (cache/content identity) fields so joined artifacts never conflate them.
 *   Default `mode: 'strict'` throws `ProvenancePublicationError` with
 *   structured diagnostics on missing `prompt`, missing `model`, or placeholder
 *   model strings such as `'unknown'` instead of downgrading to `'human'` or
 *   stamping `'unknown'`; `mode: 'lenient'` preserves `origin: 'ai'` with
 *   unresolved fields omitted.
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
