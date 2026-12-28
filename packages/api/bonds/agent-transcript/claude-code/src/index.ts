/**
 * Claude Code transcript reader for `@molecule/api-agent-transcript`.
 *
 * Reads both forms of a Claude Code session into a normalized `AgentSession`:
 * the session log Claude Code keeps at
 * `~/.claude/projects/<project>/<session-id>.jsonl` (full fidelity: the
 * assistant's markdown as written, per-message model and timestamps, and the
 * complete text of every `Write` / `Edit` / `MultiEdit`), and the plain text
 * `/export` writes (the terminal rendering: user `❯`, assistant `●`, tool
 * calls such as `Write(path)` with the lines they wrote).
 *
 * @example
 * ```typescript
 * // Parse a Claude Code `/export` plain-text transcript (native banner or Model: header).
 * import { readTranscript, setProvider } from '@molecule/api-agent-transcript'
 * import { provider } from '@molecule/api-agent-transcript-claude-code'
 *
 * setProvider(provider)
 *
 * const exportText = [
 *   ' ▐▛███▛█   Claude Code v2.1.281',
 *   '▝▜██████▀  Haiku 4.5 · Claude Max',
 *   '',
 *   '❯ Create notes.md with a short heading.',
 *   '',
 *   '● Write(notes.md)',
 *   '  ⎿  Wrote 3 lines to notes.md',
 *   '      1 # Notes',
 *   '      2',
 *   '      3 Read logs before code.',
 *   '',
 *   '● Created notes.md.',
 *   '',
 *   '✻ Cooked for 5s · done 8:43 AM',
 * ].join('\n')
 *
 * const session = readTranscript({ text: exportText, fileName: 'export.txt' })
 * // session.format === 'claude-code'
 * // session.model === 'Haiku 4.5'
 * // session.turns[0]: { role: 'user', text: 'Create notes.md with a short heading.', files: [] }
 * // session.turns[1]: { role: 'assistant', model: 'Haiku 4.5', text: 'Created notes.md.', files: [{ path: 'notes.md', kind: 'create', ... }] }
 * ```
 *
 * @example
 * ```typescript
 * // Parse a Claude Code session `.jsonl` log (each line has type, uuid/sessionId, and message).
 * import { readTranscript, setProvider } from '@molecule/api-agent-transcript'
 * import { provider } from '@molecule/api-agent-transcript-claude-code'
 *
 * setProvider(provider)
 *
 * const jsonl = [
 *   JSON.stringify({
 *     type: 'user',
 *     uuid: 'u1',
 *     version: '2.1.281',
 *     timestamp: '2026-09-24T12:00:00.000Z',
 *     message: { role: 'user', content: 'Write notes.md.' },
 *   }),
 *   JSON.stringify({
 *     type: 'assistant',
 *     uuid: 'a1',
 *     timestamp: '2026-09-24T12:00:05.000Z',
 *     message: {
 *       role: 'assistant',
 *       model: 'claude-haiku-4-5-20251001',
 *       content: [
 *         { type: 'tool_use', name: 'Write', input: { file_path: 'notes.md', content: '# Notes\n' } },
 *         { type: 'text', text: 'Done.' },
 *       ],
 *     },
 *   }),
 * ].join('\n')
 *
 * const session = readTranscript({ text: jsonl, fileName: 'session.jsonl' })
 * // session.model === 'claude-haiku-4-5-20251001'
 * // session.turns[1].files[0] === { path: 'notes.md', kind: 'create', text: '# Notes\n', complete: true }
 * ```
 *
 * @remarks
 * - **Prefer the `.jsonl` when you have it.** The `/export` text is a rendering:
 *   markdown is already applied (a `## heading` arrives as `heading`, `**bold**`
 *   as `bold`), paragraphs are re-joined from terminal wrapping, and the model
 *   comes from either an explicit `Model: <name>` / `**Model:** <name>` line
 *   in the header preamble before the first turn (which takes precedence, and
 *   is never matched from conversation body text) or the native banner
 *   (`Haiku 4.5 · Claude Max`).
 *   Edits the terminal showed collapsed ("Made 1 edit") carry no text, and a
 *   truncated preview (`… +N lines`) is marked `complete: false`.
 * - **Accepted `/export` markers:** user turns start at column 0 with `❯ ` or
 *   `> `; assistant text and tool calls start at column 0 with `● ` or `⏺ `;
 *   `Write(path)` / `Update(path)` / `Edit(path)` / `MultiEdit(path)` blocks
 *   with `⎿` result lines and numbered lines populate `turn.files`; `✻ ` status
 *   lines end the current block.
 * - Dropped from user turns: slash-command echoes (`<command-name>` ...), their
 *   output, `<system-reminder>` text, tool results, and lines Claude Code marks
 *   `isMeta`. A subagent's own messages (`isSidechain`) are not part of the
 *   session.
 * - Verified against Claude Code 2.1.281's own files; the older `>` / `⏺`
 *   markers are accepted too.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './export-text.js'
export * from './jsonl.js'
export * from './provider.js'
