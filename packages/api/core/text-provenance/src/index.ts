/**
 * Which paragraphs of a document an AI wrote — and the prompt and model behind each.
 *
 * Give it the document's blocks and the coding-agent sessions that wrote them
 * (read with `@molecule/api-agent-transcript`); it returns each block as
 * `human` or `ai`, the person's message each AI block answered (as typed),
 * the model that wrote it, and the document's AI word share. The example is
 * the whole build step for a blog or docs site: a post's markdown file and its
 * folder of transcript exports in, `provenance.json` out — per-block
 * `{ origin, prompt, model }` plus `aiShare`. `@molecule/api-text-provenance-overlap`
 * is the provider.
 *
 * @example
 * ```typescript
 * import { setProvider as setTranscriptReader } from '@molecule/api-agent-transcript'
 * import {
 *   provider as anyTranscript,
 *   readTranscriptFiles,
 * } from '@molecule/api-agent-transcript-autodetect'
 * import { attributeText, setProvider as setAttribution } from '@molecule/api-text-provenance'
 * import { provider as wordOverlap } from '@molecule/api-text-provenance-overlap'
 *
 * setTranscriptReader(anyTranscript)
 * setAttribution(wordOverlap)
 *
 * const loaded = readTranscriptFiles('/path/to/transcripts', ['session.jsonl'])
 * const result = attributeText({
 *   paragraphs: ['First paragraph.', 'Second paragraph drafted by AI.'],
 *   sessions: loaded.map((f) => f.session),
 * })
 * console.log(result.aiShare, result.paragraphs)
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
 * - **Do NOT write into `dist/` before the site's own build** — Vite empties
 *   it. Write after the build, or emit the JSON from a Vite plugin:
 *   `this.emitFile({ type: 'asset', fileName: 'my-post/provenance.json', source: JSON.stringify(map) })`.
 * - **Do NOT look a span's prompt up in `prompts` by position.** Every `ai`
 *   span carries its own `prompt` and `model`; `prompts` is the distinct list,
 *   for the count ("from 3 prompts").
 * - Extract blocks from the same Markdown parser/HTML structure that renders
 *   the page so reference links, footnotes, and loose lists stay intact and
 *   the page and map always agree.
 * - A block made of words the person typed — a heading copied from the prompt,
 *   a paragraph pasted into it — is `human`. That is correct, not a miss.
 * - A light human edit keeps a block `ai`; a rewrite that keeps less than
 *   `minAiShare` (default 0.5) of the AI's words makes it `human`. The share
 *   counts words, and a block counts wholly one way.
 * - No declared transcripts means every span is `human` and `aiShare` is 0.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
