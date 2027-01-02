/**
 * Auto-detecting transcript reader and safe declared-file loader for
 * `@molecule/api-agent-transcript`.
 *
 * - **Reader API (`detect` / `read`):** `provider` implements `AgentTranscriptReader`
 *   with `detect({ text, fileName? })` and `read({ text, fileName? })` (never
 *   `canRead()`), trying bundled harness readers in fixed order before falling back
 *   to generic `'markdown-chat'`.
 * - **Declared files & `outputName` publication:** load only explicitly declared
 *   paths relative to `transcriptsDir` (or ordered permitted roots such as
 *   `[join(transcriptsDir, slug), transcriptsDir]`) with
 *   `readTranscriptFiles(roots, declaredFiles)` (per-root realpath symlink
 *   containment; undeclared files stay private), then freeze artifacts with
 *   `prepareTranscriptArtifacts(loaded, { outputName? })` (`outputName` defaults
 *   to `file.fileName`; traversal and exact/case-insensitive collisions throw).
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
 * import { setProvider as setReader } from '@molecule/api-agent-transcript'
 * import {
 *   prepareTranscriptArtifacts,
 *   provider as autodetect,
 *   readTranscriptFiles,
 * } from '@molecule/api-agent-transcript-autodetect'
 * import {
 *   collectAuthorshipModels,
 *   createAttributionProjection,
 *   setProvider as setAttribution,
 *   withAuxiliaryContent,
 *   type AuxiliaryProvenanceInput,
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
 * }) {
 *   const loaded = readTranscriptFiles(input.transcriptDir, input.declaredFiles)
 *   const base = createAttributionProjection({
 *     paragraphs: input.units,
 *     sessions: loaded.map((f) => f.session),
 *     requireMetadata: true,
 *   })
 *   const projection = input.summaries?.length ? withAuxiliaryContent(base, input.summaries) : base
 *   return {
 *     projection,
 *     authorshipModels: collectAuthorshipModels(projection),
 *     publishedTranscripts: prepareTranscriptArtifacts(loaded),
 *   }
 * }
 * ```
 *
 * @example
 * ```typescript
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
 * import { basename } from 'node:path'
 * import {
 *   prepareTranscriptArtifacts,
 *   readTranscriptFiles,
 *   resolveTranscriptFilePath,
 * } from '@molecule/api-agent-transcript-autodetect'
 *
 * export function loadPostTranscripts(transcriptsDir: string, declaredFiles: readonly string[]) {
 *   const first = declaredFiles[0] ? resolveTranscriptFilePath(transcriptsDir, declaredFiles[0]) : null
 *   const loaded = readTranscriptFiles(transcriptsDir, declaredFiles)
 *   return {
 *     firstPath: first?.path,
 *     artifacts: prepareTranscriptArtifacts(loaded, { outputName: ({ fileName }) => basename(fileName) }),
 *   }
 * }
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Detection order:** `provider` tries `harnessReaders` in fixed order (`claude-code`, `codex`, `molecule-ide`, `gemini-cli`, `cline`, `opencode`, optional `@molecule/api-agent-transcript-pi`, `copilot-chat`, `cursor`, `aider`) and tries `@molecule/api-agent-transcript-markdown-chat` last.
 * - **Declared-file loading (`readTranscriptFiles`, `resolveTranscriptFilePath`):** resolves each declared relative path independently against `transcriptsDir` or ordered permitted roots (`[join(transcriptsDir, slug), transcriptsDir]`) without scanning directories or mutating roots. Empty `files` returns `[]`; rejects traversal, absolute/backslash/NUL paths, duplicates, broken or escaping symlinks, missing files, and (when `strict: true`, default) unrecognized formats.
 * - **Immutable publication (`prepareTranscriptArtifacts`):** validates `outputName` (defaults to `file.fileName`), throws on traversal or exact/case-insensitive collisions, and deeply freezes returned artifacts and cloned `session` objects.
 * - **Normalized turns & multi-model identity:** `session.turns` keeps human user prompts (`files: []`), strips tool/meta noise, merges consecutive same-model assistant messages, keeps distinct models separate, and leaves missing `model` as `undefined`.
 * - **File edits, fallback & runtime:** assistant file writes populate `turn.files` as `{ path, kind: 'create' | 'edit', text, complete }` (`complete: true` for whole files/diffs, `false` for truncated previews). Plain chats with speaker headings resolve as `'markdown-chat'` (bond `createReader(harnessReaders)` to require real harness exports). Server-only runtime using Node `fs`; throws in browser bundles.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './files.js'
export * from './provider.js'
