/**
 * Auto-detecting transcript reader and safe declared-file loader for
 * `@molecule/api-agent-transcript`.
 *
 * - **Reader API (`detect` / `read`):** `provider` implements
 *   `AgentTranscriptReader` with `provider.detect({ text, fileName? }): boolean`
 *   and `provider.read({ text, fileName? }): AgentSession` (there is no
 *   `canRead()` method). Tries each bundled harness reader's `detect()` in
 *   fixed order (Claude Code, Codex CLI, Molecule IDE, Gemini CLI, Cline/Roo
 *   Code, OpenCode, optional Pi peer, GitHub Copilot Chat, Cursor, Aider) and
 *   falls back to generic Markdown chat (`'markdown-chat'`) last.
 * - **Declared files & `outputName` publication:** load ONLY explicitly
 *   declared files with `readTranscriptFiles(roots, declaredFiles)` (per-root
 *   symlink containment; undeclared files stay private), then call
 *   `prepareTranscriptArtifacts(loaded, { outputName? })` to freeze artifacts
 *   and control published filenames (`outputName` defaults to `file.fileName`;
 *   pass e.g. `({ fileName }) => basename(fileName)` for flat output; traversal
 *   and exact/case-insensitive collisions throw).
 *
 * @example
 * ```typescript
 * import { setProvider as setReader } from '@molecule/api-agent-transcript'
 * import {
 *   prepareTranscriptArtifacts,
 *   provider as autodetect,
 *   readTranscriptFiles,
 * } from '@molecule/api-agent-transcript-autodetect'
 *
 * setReader(autodetect)
 * // Direct reader API uses detect() + read() (never canRead()):
 * const sample = { text: '# Codex conversation\n## User\nHi\n## Assistant\nOk\n' }
 * if (autodetect.detect(sample)) autodetect.read(sample)
 *
 * const loaded = readTranscriptFiles(
 *   ['./transcripts/my-post', './transcripts'],
 *   ['session-1.md', 'my-post/session-2.md'],
 * )
 * const artifacts = prepareTranscriptArtifacts(loaded, { outputName: (f) => f.fileName })
 * console.log(artifacts.map((a) => `${a.outputName}: ${a.session.model ?? 'unknown'}`))
 * ```
 *
 * @example
 * ```typescript
 * // Build-time composition: explicitly declared transcripts, stable source units,
 * // multiple model identities, and separate auxiliary summaries.
 * import { setProvider as setReader } from '@molecule/api-agent-transcript'
 * import {
 *   readTranscriptFiles,
 *   prepareTranscriptArtifacts,
 *   provider as autodetect,
 *   type PublishedTranscriptArtifact,
 * } from '@molecule/api-agent-transcript-autodetect'
 * import {
 *   createAttributionProjection,
 *   withAuxiliaryContent,
 *   collectAuthorshipModels,
 *   setProvider as setAttribution,
 *   type AuxiliaryProvenanceInput,
 *   type DocumentAttributionProjection,
 * } from '@molecule/api-text-provenance'
 * import { provider as overlap } from '@molecule/api-text-provenance-overlap'
 *
 * setReader(autodetect)
 * setAttribution(overlap)
 *
 * export function buildDocumentProvenance(input: {
 *   units: readonly string[]
 *   transcriptDir: string | readonly string[]
 *   declaredFiles: readonly string[]
 *   summaries?: readonly AuxiliaryProvenanceInput[]
 * }): {
 *   projection: DocumentAttributionProjection
 *   authorshipModels: readonly string[]
 *   publishedTranscripts: readonly PublishedTranscriptArtifact[]
 * } {
 *   // 1. Read ONLY explicitly declared transcript files (undeclared files on disk stay private).
 *   const loaded = readTranscriptFiles(input.transcriptDir, input.declaredFiles)
 *   const publishedTranscripts = prepareTranscriptArtifacts(loaded)
 *
 *   // 2. Freeze authorship ONCE over original article prose units across all declared sessions/models.
 *   const base = createAttributionProjection({
 *     paragraphs: input.units,
 *     sessions: loaded.map((f) => f.session),
 *     requireMetadata: true,
 *   })
 *
 *   // 3. Attach generated summaries strictly as auxiliary content: words, aiWords, aiShare,
 *   //    prompts, units, and authorshipModels stay unchanged over article prose only.
 *   const projection = input.summaries?.length
 *     ? withAuxiliaryContent(base, input.summaries)
 *     : base
 *   return {
 *     projection,
 *     authorshipModels: collectAuthorshipModels(projection),
 *     publishedTranscripts,
 *   }
 * }
 * ```
 *
 * @example
 * ```typescript
 * // Direct multi-harness detection and harness-only reader construction.
 * import { readTranscript, setProvider } from '@molecule/api-agent-transcript'
 * import { createReader, harnessReaders, provider } from '@molecule/api-agent-transcript-autodetect'
 *
 * setProvider(provider)
 * const claude = readTranscript({ text: 'Claude Code v2\nModel: claude-haiku-4-5\n\n❯ Hi\n\n● Ok.\n' })
 * const codex = readTranscript({ text: '# Codex conversation\n## User\nHi\n## Assistant\nOk\n' })
 * const ide = readTranscript({ text: '# Molecule IDE conversation\n## User\nHi\n## Assistant\nOk\n' })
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
 * ### Behavioral Guarantees
 *
 * - **Detection order:** `provider` tries `harnessReaders` in fixed order
 *   (`claude-code`, `codex`, `molecule-ide`, `gemini-cli`, `cline`, `opencode`,
 *   optional `@molecule/api-agent-transcript-pi` when installed, `copilot-chat`,
 *   `cursor`, `aider`) and tries `@molecule/api-agent-transcript-markdown-chat`
 *   LAST so generic speaker headings never claim a real harness export.
 * - **Explicit declaration, independent multi-root resolution, and immutable publication:**
 *   accepts `{ text, fileName? }` via `readTranscript()`, explicit single-path
 *   resolution via `resolveTranscriptFilePath(roots, fileName)`, or explicit
 *   file lists via `readTranscriptFiles(roots, files, { reader?, strict? })`.
 *   Pass either a single base directory or an explicit ordered list of
 *   permitted roots (for example `[join(transcriptsRoot, slug), transcriptsRoot]`):
 *   each declared relative path (bare filenames such as `'session.txt'` or
 *   prefixed relative paths such as `'post-slug/session.txt'`) is resolved
 *   independently without mutating a shared directory across sibling entries.
 *   Never write a hand-rolled prefix-stripping normalizer and never scan
 *   directories for undeclared files: undeclared files on disk stay private.
 *   Returns `[]` when `files` is empty; otherwise verifies per-root realpath
 *   containment and rejects empty names, NUL bytes, backslashes,
 *   absolute/drive paths, `.`/`..` segments, duplicate names or duplicate
 *   resolved files, missing/non-regular files, broken symlinks, and escaping
 *   symlinks. Unrecognized files throw when `strict: true` (default) or skip
 *   when `strict: false`. Pass loaded transcripts through
 *   `prepareTranscriptArtifacts(loaded, { outputName? })` before writing static
 *   copies so traversal and exact/case-insensitive duplicate output names fail
 *   loudly and returned artifacts (including `session` clones) are deeply
 *   frozen with `Object.freeze`.
 * - **Role filtering, merged turns, and multi-model identity:** `session.turns`
 *   contains normalized `{ role: 'user' | 'assistant', text, timestamp?, model?,
 *   files }`. User turns hold only human-typed text (`files: []`); injected
 *   context, system cards, tool outputs, and hidden/meta rows are stripped by
 *   each reader. Consecutive assistant messages with the same model fold into
 *   one turn; distinct models stay separate so multi-model documents preserve
 *   each unit's authoring model.
 * - **File edits and completeness:** assistant file writes populate
 *   `turn.files` as `{ path, kind: 'create' | 'edit', text, complete }`. Whole
 *   files/diffs yield `complete: true`; elided or truncated terminal previews
 *   yield `complete: false`.
 * - **Missing models:** `session.model` and `turn.model` are `undefined` when
 *   absent from the source export (never fabricated).
 * - **Generic fallback vs harness-only:** plain Markdown/text chats with
 *   `## User` / `**User:**` / `User:` markers resolve as `format: 'markdown-chat'`.
 *   To require real harness exports only, bond `createReader(harnessReaders)` or
 *   reject `session.format === 'markdown-chat'`.
 * - **Server-only runtime:** uses Node `fs` and throws in browser bundles.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './files.js'
export * from './provider.js'
