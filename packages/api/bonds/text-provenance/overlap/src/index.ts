/**
 * Text provenance by 3-word n-gram overlap, for `@molecule/api-text-provenance`.
 *
 * Indexes every 3-word sequence (`SHINGLE = 3`) the assistant produced in the
 * sessions (replies and written files) and every sequence the user typed, then
 * marks a paragraph `'ai'` when at least `minAiShare` (default `0.5`) of its
 * words are covered by assistant sequences and zero user sequences. Use
 * `createAttributionProjection()` to freeze original document authorship once
 * and store auxiliary generated content (such as summaries or margin notes)
 * strictly separately.
 *
 * @example
 * ```typescript
 * import { readTranscript, setProvider as setReader } from '@molecule/api-agent-transcript'
 * import { provider as autodetect } from '@molecule/api-agent-transcript-autodetect'
 * import { createAttributionProjection, createProvider } from '@molecule/api-text-provenance-overlap'
 *
 * setReader(autodetect)
 * const session = readTranscript({
 *   text: '## User\nUse: Why logs first.\n\n## Assistant (gpt-5.4)\nWhy logs first.\n\nLogs show what really ran.\n',
 * })
 * const res = createAttributionProjection({
 *   paragraphs: ['My lead.', 'Why logs first.', 'Logs show what really ran.'],
 *   sessions: [session],
 *   provider: createProvider(),
 * })
 * console.log(res.aiShare, res.aiWords, res.words) // 0.5 5 10
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **3-word n-gram overlap (`SHINGLE = 3`):** `words(text)` normalizes Unicode
 *   NFKC, unwraps markdown links/images (`!?[label](url)` -> `label`), strips
 *   `http(s)://` URLs, lowercases, and extracts `/[\p{L}\p{N}]+/gu` tokens.
 *   Every 3-word shingle from assistant turns (`turn.text` plus
 *   `turn.files[].text`) and user turns (`turn.text`) is indexed. Pass raw
 *   markdown or plain-text paragraphs in page order.
 * - **User-overlap exclusion:** a paragraph word counts toward
 *   `paragraph.aiWords` only when covered by at least one assistant shingle and
 *   ZERO user shingles. Headings or prose typed by the user stay `'human'`
 *   (`aiWords: 0`), even if echoed by the assistant. Paragraphs shorter than 3
 *   words match only when the exact space-padded phrase appears in an assistant
 *   text and in zero user texts.
 * - **50% paragraph threshold (`minAiShare: 0.5`):** a paragraph is classified
 *   `'ai'` when `paragraph.aiWords / paragraph.words >= minAiShare` and at least
 *   one assistant turn voted. Below threshold, it stays `'human'` with its
 *   partial `paragraph.aiWords`, contributes `0` to top-level `result.aiWords`,
 *   and omits `prompt`, `model`, and `source`. When multiple turns match, the
 *   turn with the most matching shingles wins; ties break by latest `session`,
 *   then latest `turn`. `prompt` is the nearest preceding `user` turn's `text`;
 *   `model` is `turn.model ?? session.model`.
 * - **Aggregate `aiWords` vs paragraph `aiWords`:** `paragraph.aiWords` counts
 *   ONLY the matched words inside that paragraph, whereas top-level
 *   `result.aiWords` sums WHOLE `paragraph.words` across paragraphs classified
 *   `origin === 'ai'` (a lightly edited AI paragraph counts wholly toward
 *   `result.aiWords`). `result.aiShare` is `result.words ? result.aiWords / result.words : 0`,
 *   and `result.prompts` is the deduplicated list of AI prompts in
 *   first-appearance order.
 * - **Keep auxiliary generated content separate:** derive
 *   `createAttributionProjection()` ONCE from original document paragraphs only.
 *   Store auxiliary generated content (summaries, margin notes, callouts) via
 *   `auxiliary` / `withAuxiliaryContent()` / `appendAuxiliaryContent()` so
 *   adding, removing, or changing auxiliary content or providers can NEVER alter
 *   original document authorship totals.
 * - **Safe file loading and server-only runtime:** load explicitly declared
 *   transcripts with `readTranscriptFiles(dir, declaredFiles)` (symlink-safe).
 *   Server-only (throws in browser bundles); emit `provenance.json` at build time.
 *   Passing `sessions: []` marks every paragraph `'human'` with `aiShare: 0`.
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
export * from './provider.js'
export * from './words.js'
export {
  appendAuxiliaryContent,
  type AuxiliaryProvenanceInput,
  type AuxiliaryProvenanceItem,
  createAttributionProjection,
  type CreateAttributionProjectionInput,
  type DocumentAttributionProjection,
  type DocumentAttributionUnit,
  withAuxiliaryContent,
} from '@molecule/api-text-provenance'
