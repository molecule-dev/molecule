/**
 * The transcript reader to bond when files can come from more than one harness.
 *
 * Implements `@molecule/api-agent-transcript` by trying each bundled reader's
 * `detect()` and delegating to the first that recognizes the file:
 *
 * | Harness | Files |
 * |---|---|
 * | Claude Code | `/export` text (`.txt` / `.md`), session `.jsonl` |
 * | Codex CLI | Markdown export (`.md`), rollout `.jsonl` |
 * | Molecule IDE | Markdown export (`.md`), stored conversation JSON |
 * | Gemini CLI | session `.jsonl` / `.json`, `/chat save` checkpoint |
 * | Cline / Roo Code | a task's `ui_messages.json` |
 * | OpenCode | `opencode export` JSON |
 * | Pi | session `.jsonl`, `pi --mode json` output |
 * | GitHub Copilot Chat | VS Code's "Export Chat…" `chat.json` |
 * | Cursor | "Export Chat" Markdown |
 * | Aider | `.aider.chat.history.md` |
 * | anything else | a Markdown / text chat with `## User`, `**User:**` or `User:` markers (tried last) |
 *
 * `createReader()` composes any other list, including readers of your own;
 * `harnessReaders` is the list without the generic Markdown chat reader. The example is the
 * usual job: read a post's folder of transcript exports at build time and
 * attribute its paragraphs with `@molecule/api-text-provenance`, writing
 * `provenance.json`.
 *
 * @example
 * ```typescript
 * import { readTranscript, setProvider } from '@molecule/api-agent-transcript'
 * import { createReader, harnessReaders, provider as anyTranscript } from '@molecule/api-agent-transcript-autodetect'
 *
 * setProvider(anyTranscript)
 *
 * const session = readTranscript({
 *   text: '# Codex conversation\nModel: gpt-6.2-sol\n\n## User\nHi\n\n## Assistant\nHello\n',
 *   fileName: 'chat.md',
 * })
 * const harnessOnly = createReader(harnessReaders)
 * console.log(session.format, session.turns.length, harnessOnly.name)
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
 * - **Use `readTranscriptFiles(dir, declaredFiles)` for transcript files named
 *   in front matter or config.** Never do an unchecked `join(dir, name)` (path
 *   traversal), never sweep unlisted files with `readdirSync()` and publish
 *   them silently, and never silently skip a missing or unrecognized declared
 *   transcript (that misattributes AI prose as human).
 * - **Do NOT parse an export yourself or bond a single-format reader "to be
 *   safe".** This bond reads every format above; a user turn is already only
 *   what the person typed.
 * - **A plain chat with speaker markers is read too — as `markdown-chat`,
 *   never as a harness.** When only a real harness's own file may count
 *   (attributing text to a model, say), check `session.format !==
 *   'markdown-chat'`, or bond `createReader(harnessReaders)` instead.
 * - **Do NOT import this from page or client code** — it is server-only and
 *   throws in a browser bundle.
 * - Install all four packages the example uses:
 *   `npm install @molecule/api-agent-transcript @molecule/api-agent-transcript-autodetect @molecule/api-text-provenance @molecule/api-text-provenance-overlap`.
 * - Order matters only for a file two readers would both accept. The harness
 *   readers accept disjoint formats; the generic Markdown chat reader is
 *   tried last, so it never claims a harness's own file.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './files.js'
export * from './provider.js'
