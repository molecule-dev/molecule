/**
 * Claude Code transcript reader for `@molecule/api-agent-transcript`.
 *
 * Parses both Claude Code session `.jsonl` logs (`type`, `uuid`/`sessionId`,
 * `message`) and `/export` plain-text transcripts (`❯` / `>` user, `●` / `⏺`
 * assistant) into a normalized `AgentSession` (`format: 'claude-code'`).
 *
 * @example
 * ```typescript
 * import { readTranscript, setProvider } from '@molecule/api-agent-transcript'
 * import { provider } from '@molecule/api-agent-transcript-claude-code'
 *
 * setProvider(provider)
 * const text =
 *   'Claude Code v2.1\nModel: claude-haiku-4-5\n\n❯ Write notes.md.\n\n' +
 *   '● Write(notes.md)\n  ⎿  Wrote 1 line to notes.md\n      1 # Notes\n\n● Done.\n'
 * const session = readTranscript({ text, fileName: 'export.txt' })
 * void session.format
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Detection and supported formats:** `detect()` matches Claude Code `.jsonl`
 *   session logs first (lines with `type`, `uuid`/`sessionId`, `message`), then
 *   `/export` text with Claude Code banner/markers (`❯ ` or `> ` user, `● ` or
 *   `⏺ ` assistant). Generic Markdown chats are not claimed; use
 *   `@molecule/api-agent-transcript-autodetect` for multi-harness inputs.
 * - **Role filtering:** drops slash-command echoes (`<command-name>`), command
 *   output, `<system-reminder>` blocks, tool results, `isMeta` entries, and
 *   subagent sidechains (`isSidechain`); user turns contain only human prompts.
 * - **Merged turns:** consecutive assistant entries sharing the same model fold
 *   into one assistant turn; assistant turns keep per-turn `model` and `timestamp`.
 * - **File edits and completeness:** `.jsonl` `Write`/`Edit`/`MultiEdit` tool
 *   calls yield `kind: 'create' | 'edit'` with full text (`complete: true`).
 *   `/export` `Write(path)`/`Update(path)`/`Edit(path)`/`MultiEdit(path)` blocks
 *   populate `turn.files`; collapsed edits carry empty text and truncated
 *   previews (`… +N lines`) are marked `complete: false`.
 * - **Model metadata:** `.jsonl` reads per-message `message.model`. `/export`
 *   reads a header preamble `Model: <name>` / `**Model:** <name>` line before
 *   the first turn (taking precedence over the native banner and never matching
 *   conversation body text); `model` is `undefined` when absent.
 * - **Prefer `.jsonl` when available:** `/export` text is terminal-rendered
 *   (markdown syntax already stripped and paragraphs unwrapped).
 *
 * @example
 * ```typescript
 * // Parse a Claude Code `.jsonl` session log.
 * import { readTranscript, setProvider } from '@molecule/api-agent-transcript'
 * import { provider } from '@molecule/api-agent-transcript-claude-code'
 *
 * setProvider(provider)
 * const jsonl = [
 *   JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'Write notes.md.' } }),
 *   JSON.stringify({
 *     type: 'assistant',
 *     uuid: 'a1',
 *     message: {
 *       role: 'assistant',
 *       model: 'claude-haiku-4-5',
 *       content: [
 *         { type: 'tool_use', name: 'Write', input: { file_path: 'notes.md', content: '# Notes\n' } },
 *         { type: 'text', text: 'Done.' },
 *       ],
 *     },
 *   }),
 * ].join('\n')
 * const session = readTranscript({ text: jsonl, fileName: 'session.jsonl' })
 * void session.turns[1]?.files[0]
 * ```
 *
 * @module
 */

export * from './browser-guard.js'
export * from './export-text.js'
export * from './jsonl.js'
export * from './provider.js'
