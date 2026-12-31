/**
 * Auto-detecting transcript reader and safe declared-file loader for
 * `@molecule/api-agent-transcript`.
 *
 * Tries each bundled harness reader's `detect()` in fixed order (Claude Code,
 * Codex CLI, Molecule IDE, Gemini CLI, Cline/Roo Code, OpenCode, optional Pi
 * peer, GitHub Copilot Chat, Cursor, Aider) and falls back to generic Markdown
 * chat (`'markdown-chat'`) last. Use `readTranscriptFiles()` and
 * `prepareTranscriptArtifacts()` to load and publish ONLY explicitly declared
 * transcript files with symlink containment and duplicate output-name checks.
 *
 * @example
 * ```typescript
 * import { setProvider as setReader } from '@molecule/api-agent-transcript'
 * import {
 *   readTranscriptFiles,
 *   prepareTranscriptArtifacts,
 *   provider as autodetect,
 * } from '@molecule/api-agent-transcript-autodetect'
 *
 * setReader(autodetect)
 *
 * // Load ONLY explicitly declared transcript files (undeclared files stay private).
 * const loaded = readTranscriptFiles('./transcripts', ['session-1.md'])
 * const artifacts = prepareTranscriptArtifacts(loaded)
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
 *   transcriptDir: string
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
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Detection order:** `provider` tries `harnessReaders` in fixed order
 *   (`claude-code`, `codex`, `molecule-ide`, `gemini-cli`, `cline`, `opencode`,
 *   optional `@molecule/api-agent-transcript-pi` when installed, `copilot-chat`,
 *   `cursor`, `aider`) and tries `@molecule/api-agent-transcript-markdown-chat`
 *   LAST so generic speaker headings never claim a real harness export.
 * - **Explicit declaration, safe file loading, and publication:** accepts
 *   `{ text, fileName? }` via `readTranscript()` or explicit file lists via
 *   `readTranscriptFiles(dir, files, { reader?, strict? })`. Never scans
 *   directories for undeclared files: undeclared files on disk stay private.
 *   Returns `[]` when `files` is empty; otherwise verifies `dir` realpath
 *   containment and rejects empty names, NUL bytes, backslashes,
 *   absolute/drive paths, `.`/`..` segments, duplicates, missing/non-regular
 *   files, and escaping symlinks. Unrecognized files throw when `strict: true`
 *   (default) or skip when `strict: false`. Pass loaded transcripts through
 *   `prepareTranscriptArtifacts(loaded, { outputName? })` before writing static
 *   copies so traversal and duplicate/case-colliding output names fail loudly.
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
