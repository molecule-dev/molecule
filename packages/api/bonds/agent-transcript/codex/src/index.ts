/**
 * Codex CLI transcript reader for `@molecule/api-agent-transcript`.
 *
 * Parses both Codex CLI rollout `.jsonl` logs (`session_meta`, `turn_context`,
 * `response_item`) and `# Codex conversation` Markdown exports (`## User`,
 * `## Assistant`, `## Activity`) into a normalized `AgentSession`
 * (`format: 'codex'`).
 *
 * @example
 * ```typescript
 * import { readTranscript, setProvider } from '@molecule/api-agent-transcript'
 * import { provider } from '@molecule/api-agent-transcript-codex'
 *
 * setProvider(provider)
 * const text =
 *   '# Codex conversation\nModel: gpt-6.2-sol\n\n## User\nCreate notes.md.\n\n' +
 *   '## Assistant\nCreated notes.md.\n\n## Activity\n    Add: notes.md\n    # Notes\n'
 * const session = readTranscript({ text, fileName: 'codex-session.md' })
 * void session.format
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Detection and supported formats:** `detect()` matches rollout `.jsonl`
 *   logs (`session_meta`/`turn_context`/`response_item`) and `# Codex conversation`
 *   Markdown exports; generic Markdown chats are left to
 *   `@molecule/api-agent-transcript-markdown-chat` (via `autodetect`).
 * - **Role filtering:** drops injected `<environment_context>` /
 *   `<user_instructions>` blocks and `developer` messages; `## User` messages
 *   are never scanned for patches. Only top-level `## User`, `## Assistant`
 *   (with optional `(<model>)`), and `## Activity` headings outside fenced code
 *   blocks split Markdown exports (assistant `##` headings stay inside its reply).
 * - **Merged turns:** consecutive assistant replies sharing a model merge into
 *   one turn; per-turn model changes (`## Assistant (<model>)` or `turn_context`)
 *   keep turns separate.
 * - **File edits and completeness:** parses rendered `Add:` / `Update:` /
 *   `Delete:` activity blocks and `*** Begin Patch` patches (raw, JSON-encoded,
 *   or `tools.apply_patch(...)` calls). `Add` yields `kind: 'create'` with full
 *   file content (`complete: true`); `Update` yields `kind: 'edit'` with added
 *   lines (`complete: true`).
 * - **Missing models:** rollout `.jsonl` populates `turn.model` from
 *   `turn_context.model`. Standard Markdown exports omit model/timestamps unless
 *   preamble `Model:` / `Started:` or `## Assistant (<model>)` headers are
 *   present; otherwise `model` is `undefined`.
 *
 * @example
 * ```typescript
 * // Parse a Codex CLI rollout `.jsonl` log.
 * import { readTranscript, setProvider } from '@molecule/api-agent-transcript'
 * import { provider } from '@molecule/api-agent-transcript-codex'
 *
 * setProvider(provider)
 * const rollout = [
 *   JSON.stringify({ type: 'session_meta', payload: { cli_version: '0.156.1' } }),
 *   JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.2-sol' } }),
 *   JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Create notes.md.' }] } }),
 *   JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', input: '*** Begin Patch\n*** Add File: notes.md\n+# Notes\n*** End Patch' } }),
 *   JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] } }),
 * ].join('\n')
 * const session = readTranscript({ text: rollout, fileName: 'rollout.jsonl' })
 * void session.turns[1]?.files[0]
 * ```
 *
 * @module
 */

export * from './browser-guard.js'
export * from './markdown-export.js'
export * from './patch.js'
export * from './provider.js'
export * from './rollout.js'
