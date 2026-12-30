/**
 * Which paragraphs of a document an AI wrote, and the prompt and model behind each.
 *
 * Give it the document's original blocks and the coding-agent sessions that
 * wrote them (read with `@molecule/api-agent-transcript`); it returns each
 * block as `human` or `ai`, the person's message each AI block answered, the
 * model that wrote it, and the document's AI word share. Use
 * `createAttributionProjection()` to derive an immutable projection once from
 * original document units and store auxiliary generated content (such as
 * summaries or margin notes) separately. `@molecule/api-text-provenance-overlap`
 * is the standard provider.
 *
 * @example
 * ```typescript
 * import { setProvider as setReader } from '@molecule/api-agent-transcript'
 * import { provider as autodetect, readTranscriptFiles } from '@molecule/api-agent-transcript-autodetect'
 * import { createAttributionProjection, setProvider } from '@molecule/api-text-provenance'
 * import { provider as overlap } from '@molecule/api-text-provenance-overlap'
 *
 * setReader(autodetect)
 * setProvider(overlap)
 * const loaded = readTranscriptFiles('/path/to/transcripts', ['session.jsonl'])
 * const proj = createAttributionProjection({
 *   paragraphs: ['First paragraph.', 'Second paragraph drafted by AI.'],
 *   sessions: loaded.map((f) => f.session),
 *   auxiliary: [{ id: 's0', kind: 'summary', text: 'Overview.', unitIndex: 0 }],
 * })
 * console.log(proj.aiShare, proj.auxiliary)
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
 * - **Immutable projection and separate auxiliary content:** derive
 *   `createAttributionProjection()` ONCE from the original document text units
 *   only. String metadata (`id`, `kind`, `prompt`, `model`) is trimmed and
 *   whitespace-only required metadata is rejected. Store auxiliary generated
 *   content (summaries, margin notes, callouts) in `projection.auxiliary` via
 *   `auxiliary` / `withAuxiliaryContent()` / `appendAuxiliaryContent()`, which
 *   defensively clone and deep-freeze incoming mutable projections (such as
 *   JSON-restored plain objects). Auxiliary items are deeply frozen outside the
 *   document units and can NEVER alter `words`, `aiWords`, `aiShare`, `prompts`,
 *   or `units`.
 * - **Safe file loading and build-time execution:** always load declared
 *   transcript files via `readTranscriptFiles(dir, declaredFiles)` so symlinks
 *   stay contained and missing files fail loudly. Server-only (throws in browser
 *   bundles); run at build time and emit `provenance.json` after or inside the
 *   build. Do not look a span's prompt up in `prompts` by index; read `unit.prompt`
 *   and `unit.model` directly. No declared transcripts means all units are
 *   `'human'` and `aiShare` is `0`.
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
 * @module
 */

export * from './browser-guard.js'
export * from './projection.js'
export * from './provider.js'
export * from './types.js'
