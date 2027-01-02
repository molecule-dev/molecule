/**
 * Which paragraphs of a document an AI wrote, and the prompt and model behind each.
 *
 * Call `createPublishedProvenance()` (default `mode: 'strict'`) to produce a
 * deeply frozen public DTO `{ version: 1, words, aiWords, aiShare, models,
 * prompts, spans, auxiliary }` from stable prose blocks and declared coding-agent
 * sessions (`@molecule/api-agent-transcript-autodetect`). Attach generated
 * summaries via `auxiliary` / `withPublishedAuxiliary()` and project them via
 * `projectAuxiliarySpans()` / `projectPublishedProvenance()` without altering
 * original authorship totals. `@molecule/api-text-provenance-overlap` is the
 * standard provider.
 *
 * @example
 * ```typescript
 * import {
 *   createPublishedProvenance,
 *   projectAuxiliarySpans,
 *   setProvider as setAttribution,
 * } from '@molecule/api-text-provenance'
 * import { provider as overlap } from '@molecule/api-text-provenance-overlap'
 *
 * setAttribution(overlap)
 *
 * const dto = createPublishedProvenance({
 *   paragraphs: ['Human authored article prose.'],
 *   sessions: [],
 *   auxiliary: [
 *     { id: 'sum-intro', kind: 'summary', sectionId: 'intro', contentHash: 'h1', text: 'TL;DR.' },
 *   ],
 * })
 * // { version: 1, words, aiWords, aiShare, models, prompts, spans, auxiliary }
 * const auxSpans = projectAuxiliarySpans(dto)
 * console.log(dto.version, dto.words, dto.aiWords, dto.aiShare, dto.models, auxSpans)
 * ```
 *
 * @example
 * ```typescript
 * // Build-time composition: explicitly declared transcripts, stable source units,
 * // multiple model identities, separate auxiliary summaries, and strict public DTO output.
 * import {
 *   createPublishedProvenance,
 *   projectPublishedProvenance,
 *   setProvider as setAttribution,
 *   type AuxiliaryProvenanceInput,
 *   type PublishedProvenanceView,
 *   type StrictPublishedProvenanceSpan,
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
 *   transcriptDir: string | readonly string[]
 *   declaredFiles: readonly string[]
 *   summaries?: readonly AuxiliaryProvenanceInput[]
 * }): {
 *   view: PublishedProvenanceView<StrictPublishedProvenanceSpan>
 *   publishedTranscripts: readonly PublishedTranscriptArtifact[]
 * } {
 *   // 1. Load ONLY explicitly declared transcript files (never sweep disk; undeclared files stay private).
 *   const loaded = readTranscriptFiles(input.transcriptDir, input.declaredFiles)
 *   const publishedTranscripts = prepareTranscriptArtifacts(loaded)
 *
 *   // 2. Build the strict public DTO in one call (mode: 'strict' default).
 *   //    words, aiWords, aiShare, models, prompts, and spans cover original prose only.
 *   const provenance = createPublishedProvenance({
 *     paragraphs: input.units,
 *     sessions: loaded.map((f) => f.session),
 *     ...(input.summaries?.length ? { auxiliary: input.summaries } : {}),
 *   })
 *
 *   // 3. Project original spans alongside available auxiliary spans without altering original totals.
 *   return { view: projectPublishedProvenance(provenance), publishedTranscripts }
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
 * - **Strict publication (`createPublishedProvenance`):** default `mode: 'strict'` throws `ProvenancePublicationError` on missing `prompt`/`model` or placeholder models (`'unknown'`), never downgrading to `'human'`. `mode: 'lenient'` keeps `origin: 'ai'` with unresolved fields omitted.
 * - **Overlap & thresholds:** `@molecule/api-text-provenance-overlap` matches 3-word shingles (`SHINGLE = 3`) excluding user words. Paragraphs become `'ai'` at `paragraph.aiWords / paragraph.words >= minAiShare` (default `0.5`); top-level `aiWords` sums whole `'ai'` paragraph words (`aiShare = words ? aiWords / words : 0`).
 * - **Serialization & isolation:** `serializeAttributionProjection()` emits allowlisted frozen `{ version: 1, words, aiWords, aiShare, models, prompts, spans, auxiliary }` without leaking `source` indices; empty `sessions: []` still reports real word counts (`aiShare: 0`).
 * - **Auxiliary projection:** `withPublishedAuxiliary()`, `projectAuxiliarySpans()`, and `projectPublishedProvenance()` keep `sectionId` distinct from `contentHash`, omit `available: false` from `auxiliarySpans`, and never alter original totals or `collectAuthorshipModels()`.
 * - **Projection & transcripts:** `createAttributionProjection()` reconciles totals, trims metadata, rejects duplicate auxiliary `id`s, and keeps per-turn `model`/`source`. Load declared transcripts via `readTranscriptFiles()` + `prepareTranscriptArtifacts()`; read `span.prompt`/`span.model` directly; server-only.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './projection.js'
export * from './provider.js'
export * from './types.js'
