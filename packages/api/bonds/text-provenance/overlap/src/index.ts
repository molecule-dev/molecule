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
 * - **`attributeText` inputs (`AttributionInput` from `@molecule/api-text-provenance`):**
 *   `attributeText({ paragraphs, sessions, options?: { minAiShare?: number } })`
 *   (or `provider.attribute(input)` / `createProvider().attribute(input)`).
 *   `paragraphs` is an ordered array of raw markdown or plain-text blocks (do not
 *   strip or render markdown first). `sessions` is the `AgentSession[]` array from
 *   `@molecule/api-agent-transcript` (passing `[]` marks every paragraph `'human'`
 *   with `aiShare: 0`). `options.minAiShare` defaults to `0.5`.
 * - **Output shape (`Attribution`, `ParagraphAttribution`, and projected `spans`):**
 *   Returns `{ paragraphs, words, aiWords, aiShare, prompts }`.
 *   Each item in `paragraphs` is `{ index, origin: 'human' | 'ai', words, aiWords, prompt?, model?, source?: { session, turn } }`.
 *   Callers project `result.paragraphs` with `blocks[p.index]` into `spans` (as in
 *   the example above) where each `'ai'` span carries `{ text, origin: 'ai', prompt, model }`
 *   and each `'human'` span carries `{ text, origin: 'human' }`.
 *   Top-level `result.words` sums every `p.words`, `result.aiWords` sums whole `p.words`
 *   across paragraphs classified `origin === 'ai'`, `result.aiShare` is
 *   `result.words ? result.aiWords / result.words : 0` (`0..1`), and `result.prompts`
 *   is the deduplicated list of AI prompts in first-appearance order.
 *   On an `'ai'` entry, `prompt` is the nearest preceding `user` turn's `text` in the
 *   winning session and `model` is `turn.model ?? session.model` (either is `undefined`
 *   when absent from the transcript).
 * - **Matching semantics (`SHINGLE = 3`, `words`, `shingles`):**
 *   `words(text)` normalizes Unicode NFKC, unwraps markdown links/images
 *   (`!?[label](url)` -> `label`), strips `http(s)://` URLs, lowercases, and extracts
 *   `/[\p{L}\p{N}]+/gu` tokens (letters and digits only), so markdown formatting and
 *   terminal line wrapping match published prose.
 *   Every 3-word shingle from assistant turns (`turn.text` plus `turn.files[].text`)
 *   and user turns (`turn.text`) is indexed. A paragraph word counts toward
 *   `paragraph.aiWords` only when covered by an assistant shingle and by ZERO user
 *   shingles, so user-echoed headings or pasted prose stay `'human'` (`aiWords: 0`).
 *   Paragraphs shorter than 3 words are `'ai'` only when the exact space-padded phrase
 *   appears in an assistant text and in no user text.
 *   A paragraph is `'ai'` when `paragraph.aiWords / paragraph.words >= minAiShare`
 *   (default `0.5`) and at least one assistant turn voted; below threshold, it stays
 *   `'human'` with its partial `paragraph.aiWords`, contributes `0` to top-level
 *   `result.aiWords`, and omits `prompt`, `model`, and `source`. Lightly edited AI
 *   paragraphs stay `'ai'` because changing one word breaks at most three shingles.
 *   When multiple turns match, the turn with the most matching shingles wins; ties
 *   break by latest `session` index, then latest `turn` index (later revision wins).
 * - **Do NOT write your own transcript parser, paragraph matcher or prompt
 *   pairing.** Bond the packages as shown and install all four:
 *   `npm install @molecule/api-agent-transcript @molecule/api-agent-transcript-autodetect @molecule/api-text-provenance @molecule/api-text-provenance-overlap`.
 * - **Use `readTranscriptFiles(dir, declaredFiles)`** so front-matter filenames
 *   are realpath-contained, unlisted files are never published accidentally,
 *   and missing or unreadable declared transcripts fail loudly instead of
 *   silently turning AI prose into human prose.
 * - **Server-only:** do NOT import this package from page or client code; it throws
 *   in a browser bundle. Run attribution at build time and hand `provenance.json` or
 *   spans to the client/prerender.
 * - **Do NOT write into `dist/` before the site's own build:** Vite empties
 *   it. Write after the build, or emit the JSON from a Vite plugin:
 *   `this.emitFile({ type: 'asset', fileName: 'my-post/provenance.json', source: JSON.stringify(map) })`.
 * - **Do NOT look a span's prompt up in `prompts` by position.** Every `ai`
 *   span carries its own `prompt` and `model`; `prompts` is the distinct list,
 *   for counts ("from 3 prompts"). `spans[i]` corresponds to block `i` of
 *   `markdownBlocks(file)`.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './words.js'
