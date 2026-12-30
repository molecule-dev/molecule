/**
 * Molecule IDE transcript reader for `@molecule/api-agent-transcript`.
 *
 * Parses stored Molecule IDE conversation JSON (`{ messages }` or a bare
 * `messages` array) and `# Molecule IDE conversation` Markdown exports into a
 * normalized `AgentSession` (`format: 'molecule-ide'`).
 *
 * @example
 * ```typescript
 * import { readTranscript, setProvider } from '@molecule/api-agent-transcript'
 * import { provider } from '@molecule/api-agent-transcript-molecule-ide'
 *
 * setProvider(provider)
 * const json = JSON.stringify({
 *   projectId: 'proj_123',
 *   messages: [
 *     { role: 'user', content: 'Create notes.md.' },
 *     { role: 'assistant', model: 'gpt-6.2-sol', content: 'Done.', toolCalls: [{ name: 'write_file', input: { path: 'notes.md', content: '# Notes\n' } }] },
 *   ],
 * })
 * const session = readTranscript({ text: json, fileName: 'conversation.json' })
 * void session.format
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Detection and supported formats:** `detect()` claims ONLY stored JSON
 *   carrying Molecule IDE markers (`toolCalls` with `name` + `input`, content
 *   `blocks`, or `projectId` / `aiContext`) or Markdown starting with
 *   `# Molecule IDE conversation` plus `## User` / `## Assistant` headings.
 *   Generic chat logs are not claimed (handled last by `markdown-chat` in
 *   `autodetect`).
 * - **Role filtering:** drops platform-generated rows (`hidden: true`,
 *   `[auto-continue]`, `[project-context]`) and `system` cards; user turns hold
 *   only what the person typed (`files: []`).
 * - **Merged turns:** consecutive assistant turns with the same model fold into
 *   one turn; turns from different models stay separate to preserve per-turn
 *   model attribution.
 * - **File edits and completeness:** `write_file` / `edit_file` tool calls,
 *   Markdown `## Activity` (`Add:` / `Update:`), and fenced `diff` writes
 *   populate `turn.files` (`kind: 'create' | 'edit'`). Elided stored content
 *   (`[elided N chars; the file is on disk]`) is preserved with `text: ''` and
 *   `complete: false`.
 * - **Missing models:** `turn.model` and `session.model` come from message
 *   `model`, preamble `Model:`, or `## Assistant (<model>)` headings, and stay
 *   `undefined` when absent.
 *
 * @example
 * ```typescript
 * // Parse a `# Molecule IDE conversation` Markdown export.
 * import { readTranscript, setProvider } from '@molecule/api-agent-transcript'
 * import { provider } from '@molecule/api-agent-transcript-molecule-ide'
 *
 * setProvider(provider)
 * const md =
 *   '# Molecule IDE conversation\nModel: gpt-6.2-sol\n\n## User\nCreate notes.md.\n\n' +
 *   '## Assistant\nCreated notes.md.\n\n## Activity\n    Add: notes.md\n    # Notes\n'
 * const session = readTranscript({ text: md, fileName: 'conversation.md' })
 * void session.turns[1]?.files[0]
 * ```
 *
 * @module
 */

export * from './browser-guard.js'
export * from './conversation.js'
export * from './markdown-export.js'
export * from './provider.js'
