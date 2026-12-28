/**
 * The transcript reader to bond when files can come from more than one harness.
 *
 * Implements `@molecule/api-agent-transcript` by trying each bundled reader's
 * `detect()` in order and delegating to the first that recognizes the file:
 *
 * | Harness | `format` | Package | Files |
 * |---|---|---|---|
 * | Claude Code | `'claude-code'` | `@molecule/api-agent-transcript-claude-code` | `/export` text (`.txt` / `.md`), session `.jsonl` |
 * | Codex CLI | `'codex'` | `@molecule/api-agent-transcript-codex` | Markdown export (`.md`), rollout `.jsonl` |
 * | Molecule IDE | `'molecule-ide'` | `@molecule/api-agent-transcript-molecule-ide` | Markdown export (`.md`), stored conversation JSON |
 * | Gemini CLI | `'gemini-cli'` | `@molecule/api-agent-transcript-gemini-cli` | session `.jsonl` / `.json`, `/chat save` checkpoint |
 * | Cline / Roo Code | `'cline'` | `@molecule/api-agent-transcript-cline` | a task's `ui_messages.json` |
 * | OpenCode | `'opencode'` | `@molecule/api-agent-transcript-opencode` | `opencode export` JSON |
 * | Pi (optional peer) | `'pi'` | `@molecule/api-agent-transcript-pi` | session `.jsonl`, `pi --mode json` output (loaded when installed) |
 * | GitHub Copilot Chat | `'copilot-chat'` | `@molecule/api-agent-transcript-copilot-chat` | VS Code "Export Chat..." `chat.json` |
 * | Cursor | `'cursor'` | `@molecule/api-agent-transcript-cursor` | "Export Chat" Markdown |
 * | Aider | `'aider'` | `@molecule/api-agent-transcript-aider` | `.aider.chat.history.md` |
 * | Generic Markdown chat (tried last) | `'markdown-chat'` | `@molecule/api-agent-transcript-markdown-chat` | Markdown / text chat with `## User`, `**User:**`, or `User:` markers |
 *
 * `createReader(readers)` composes any custom list of `AgentTranscriptReader`
 * instances; `harnessReaders` is the ordered harness-only list without
 * `@molecule/api-agent-transcript-markdown-chat`. The example below shows the
 * standard build-time provenance pipeline with `@molecule/api-text-provenance`.
 *
 * @example
 * ```typescript
 * // Autodetect Claude Code, Codex CLI, and Molecule IDE transcripts via readTranscript().
 * import { readTranscript, setProvider } from '@molecule/api-agent-transcript'
 * import {
 *   createReader,
 *   harnessReaders,
 *   provider as anyTranscript,
 * } from '@molecule/api-agent-transcript-autodetect'
 *
 * setProvider(anyTranscript)
 *
 * // 1. Claude Code `/export` text (native `Model · Plan` banner or `Model:` header, `❯` / `●` turns, `Write(path)` blocks)
 * const claude = readTranscript({
 *   text: 'Claude Code v2.1.281\nModel: claude-haiku-4-5\n\n❯ Write notes.md\n\n● Write(notes.md)\n  ⎿  Wrote 1 line to notes.md\n      1 # Notes\n\n● Done.\n',
 *   fileName: 'claude.txt',
 * })
 *
 * // 2. Codex CLI Markdown export (`# Codex conversation`, `Model:`, `## User` / `## Assistant` / `## Activity`)
 * const codex = readTranscript({
 *   text: '# Codex conversation\nModel: gpt-6.2-sol\n\n## User\nHi\n\n## Assistant\nHello\n',
 *   fileName: 'codex.md',
 * })
 *
 * // 3. Molecule IDE Markdown export (`# Molecule IDE conversation`) or stored JSON (`{ projectId, messages }`)
 * const ide = readTranscript({
 *   text: '# Molecule IDE conversation\nModel: gpt-6.2-sol\n\n## User\nHi\n\n## Assistant\nHello\n',
 *   fileName: 'ide.md',
 * })
 *
 * // Use createReader(harnessReaders) when generic `markdown-chat` logs should be rejected.
 * const harnessOnly = createReader(harnessReaders)
 * console.log(claude.format, codex.format, ide.format, harnessOnly.format, harnessOnly.label)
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
 * - **`readTranscriptFiles(dir, files, options?)` path resolution and return shape:**
 *   Returns `[]` immediately when `files` is empty (without checking `dir`).
 *   Otherwise verifies `dir` exists, resolves `realpathSync(dir)`, and validates every
 *   declared relative path: rejects empty strings, NUL bytes, backslashes, absolute or
 *   drive-prefixed paths, empty / `.` / `..` segments, duplicate names, missing files,
 *   non-regular files, and symlinks resolving outside `dir`. Reads UTF-8 text and parses
 *   with `options.reader ?? provider`; throws on unrecognized formats by default
 *   (`strict: true`), or skips them when `strict: false`. Returns `LoadedTranscriptFile[]`
 *   in declaration order: `{ fileName, path, text, session }` (`path` is the resolved
 *   realpath). Never do an unchecked `join(dir, name)` or sweep unlisted files with
 *   `readdirSync()`.
 * - **Returned `session` shape (`AgentSession` from `@molecule/api-agent-transcript`):**
 *   `{ format, harness, harnessVersion?, model?, startedAt?, turns }`. Each `AgentTurn`
 *   in `turns` is `{ role: 'user' | 'assistant', text, timestamp?, model?, files }`,
 *   where `user` turns carry only what the person typed (`files: []`), consecutive
 *   assistant messages fold into one turn, and each `AgentFileWrite` in `files` is
 *   `{ path, kind: 'create' | 'edit', text, complete }`.
 * - **Do NOT parse an export yourself or bond a single-format reader "to be
 *   safe".** This bond already bundles every format above; a user turn contains only
 *   what the person typed.
 * - **Generic Markdown chats (`'markdown-chat'`) vs harness exports:** a plain chat
 *   with speaker markers is accepted last as `format: 'markdown-chat'`, never as a
 *   harness. When only a real harness export may count, check
 *   `session.format !== 'markdown-chat'` or bond `createReader(harnessReaders)`.
 * - **Server-only:** do NOT import this from page or client code; it uses Node `fs`
 *   and throws in a browser bundle.
 * - Install all four packages for provenance:
 *   `npm install @molecule/api-agent-transcript @molecule/api-agent-transcript-autodetect @molecule/api-text-provenance @molecule/api-text-provenance-overlap`.
 * - Detection order: harness readers accept disjoint formats; `@molecule/api-agent-transcript-pi`
 *   is resolved dynamically as an optional peer when installed; `@molecule/api-agent-transcript-markdown-chat`
 *   is tried last so it never claims a harness export.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './files.js'
export * from './provider.js'
