/**
 * Text provenance by word overlap, for `@molecule/api-text-provenance`.
 *
 * Indexes every three-word sequence the assistant produced in the sessions
 * (its replies and the files it wrote) and every sequence the user typed,
 * then marks a paragraph `ai` when at least `minAiShare` (default 0.5) of its
 * words are covered by assistant sequences and by no user sequence. The turn
 * that contributed the most sequences is the paragraph's source; its prompt
 * is the user message just before it, and its model is the turn's. The
 * example is the whole build step: a post's markdown file and its folder of
 * transcript exports in, `provenance.json` out.
 *
 * @example
 * ```typescript
 * import { readTranscript, setProvider as setReader } from '@molecule/api-agent-transcript'
 * import { provider as autodetect } from '@molecule/api-agent-transcript-autodetect'
 * import { attributeText, setProvider as setAttribution } from '@molecule/api-text-provenance'
 * import { createProvider } from '@molecule/api-text-provenance-overlap'
 *
 * setReader(autodetect)
 * setAttribution(createProvider())
 *
 * const session = readTranscript({
 *   text: '## User\nUse: Why logs first.\n\n## Assistant (gpt-5.4)\nWhy logs first.\n\nLogs show what really ran.\n',
 * })
 * const res = attributeText({
 *   paragraphs: ['My lead.', 'Why logs first.', 'Logs show what really ran.'],
 *   sessions: [session],
 * })
 * console.log(res.aiShare, res.aiWords, res.words) // 0.5 5 10
 * ```
 *
 * @example
 * ```typescript
 * // provenance.ts — runs in Node at build time (a build script or a Vite plugin), never in the page.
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
 * - **Do NOT write your own transcript parser, paragraph matcher or prompt
 *   pairing.** Bond the packages exactly as the example does, and install all
 *   four:
 *   `npm install @molecule/api-agent-transcript @molecule/api-agent-transcript-autodetect @molecule/api-text-provenance @molecule/api-text-provenance-overlap`.
 * - **Use `readTranscriptFiles(dir, declaredFiles)`** so front-matter filenames
 *   are realpath-contained, unlisted files are never published accidentally,
 *   and missing or unreadable declared transcripts fail loudly instead of
 *   silently turning AI prose into human prose.
 * - **Do NOT import these from page or client code.** They are server-only and
 *   throw in a browser bundle. Run the example at build time; the page reads
 *   its output (the file, or the spans handed to the prerender).
 * - **Do NOT write into `dist/` before the site's own build:** Vite empties
 *   it. Write after the build, or emit the JSON from a Vite plugin:
 *   `this.emitFile({ type: 'asset', fileName: 'my-post/provenance.json', source: JSON.stringify(map) })`.
 * - **Do NOT look a span's prompt up in `prompts` by position.** Every `ai`
 *   span carries its own `prompt` and `model`; `prompts` is the distinct list,
 *   for the count ("from 3 prompts").
 * - `spans[i]` is block `i` of `markdownBlocks(file)`. Render the page from
 *   these same spans (see `@molecule/app-margin-notes-react`, whose example
 *   takes this file as its input) so the page and the map always agree.
 * - **Unmatched and user-echoed blocks:** a paragraph with no matching
 *   assistant sequences (or zero words) stays `human` with `aiWords: 0` and no
 *   `prompt`, `model`, or `source`. Any word covered by a sequence the person
 *   typed (a heading dictated in the prompt, or prose pasted into it and
 *   echoed by the assistant or written into a file) is excluded from
 *   `aiWords`, so user-echoed blocks stay `human`. That is intentional, not a
 *   miss.
 * - Compares words only (letters and digits, lowercase), so markdown in the
 *   session (`**bold**`, `## heading`, links) matches the rendered prose, and
 *   a Claude Code `/export`'s re-wrapped text matches too. Pass the markdown
 *   blocks as they are; do not strip or render them first.
 * - **Ambiguous and partial overlap:** changing a word breaks at most three
 *   sequences, so a lightly edited AI paragraph stays `ai`. When overlap falls
 *   below `minAiShare` (default `0.5`), the paragraph stays `human` with its
 *   partial `paragraph.aiWords` reported, contributes `0` to top-level
 *   `result.aiWords`, and carries no `prompt`, `model`, or `source`. When
 *   several assistant turns wrote the same words (a draft, then a revision),
 *   the turn with the most matching sequences wins, and the later session or
 *   turn breaks ties.
 * - A paragraph shorter than three words is `ai` only when the whole phrase
 *   appears in an assistant text and in no user text.
 * - **Word-count and share semantics:** `paragraph.aiWords` counts matched
 *   assistant-only words inside that paragraph (which may be non-zero on a
 *   below-threshold `human` paragraph, or smaller than `paragraph.words` on a
 *   lightly edited `ai` paragraph). Top-level `result.aiWords` sums whole
 *   `p.words` across all paragraphs classified `origin === 'ai'`, and
 *   `result.aiShare = result.words ? result.aiWords / result.words : 0`.
 *   An AI paragraph carries `prompt` (nearest preceding user turn) and `model`
 *   (`turn.model ?? session.model`), either of which is `undefined` if the
 *   source transcript omits them.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './words.js'
