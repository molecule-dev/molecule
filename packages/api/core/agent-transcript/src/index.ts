/**
 * One normalized shape for a coding agent's session, whatever harness recorded it.
 *
 * Defines `AgentSession` — the turns of a conversation (the user's messages as
 * typed, the assistant's prose replies, and the files each assistant turn
 * wrote) — and the `AgentTranscriptReader` contract that format bonds
 * implement. Readers, one per real export format: `@molecule/api-agent-transcript-claude-code`
 * (the `/export` text and the session `.jsonl`), `-codex` (the Markdown export
 * and the rollout `.jsonl`), `-molecule-ide` (a Molecule IDE conversation's
 * JSON or Markdown export). `@molecule/api-agent-transcript-autodetect` bundles all three and
 * picks the one that recognizes each file — bond that.
 *
 * The example is what most apps want transcripts for: read a post's folder of
 * transcript exports at build time and attribute the post's paragraphs with
 * `@molecule/api-text-provenance`, writing `provenance.json`. To read one
 * file on its own: `readTranscript({ text, fileName })` returns the session.
 *
 * @example
 * ```typescript
 * import { readTranscript, setProvider } from '@molecule/api-agent-transcript'
 * import {
 *   provider as anyTranscript,
 *   readTranscriptFiles,
 * } from '@molecule/api-agent-transcript-autodetect'
 *
 * setProvider(anyTranscript)
 *
 * const session = readTranscript({ text: '## User\nHi\n\n## Assistant\nHello\n', fileName: 'chat.md' })
 * const loaded = readTranscriptFiles('/path/to/transcripts', ['session.jsonl'])
 * console.log(session.turns.length, loaded.length)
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
 * - **Do NOT parse an export yourself** (splitting on `---`, `❯`, `## User`,
 *   role labels). The readers already drop harness noise: a user turn is only
 *   what the person typed — no environment blocks, slash-command echoes,
 *   auto-continue messages or tool results — so it is safe to show as "the
 *   prompt".
 * - **Do NOT import this from page or client code.** It is server-only and
 *   throws in a browser bundle; read transcripts at build time or in your API.
 * - **Use `readTranscriptFiles(dir, declaredFiles)` from
 *   `@molecule/api-agent-transcript-autodetect`** when resolving files named in
 *   front matter: it checks realpath containment, rejects traversal and
 *   duplicates, never sweeps unlisted files from disk, and fails loudly on a
 *   missing or unrecognized declared file instead of silently misattributing AI
 *   prose as human.
 * - Keep each transcript's original file name and pass it as `fileName` — it
 *   is a detection hint.
 * - Assistant text is prose only. Tool calls are not text; the files they
 *   wrote are in `turn.files` (`create` = whole file, `edit` = the replacement
 *   text), and content an agent put in a file counts as the agent's writing.
 * - Exports lose detail, and `complete: false` says so. Claude Code's
 *   `/export` renders markdown (headings lose their `#`, bold loses its `**`)
 *   and collapses some edits; prefer its session `.jsonl` when you have it.
 * - Parsing is pure and synchronous; nothing is fetched or written.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
