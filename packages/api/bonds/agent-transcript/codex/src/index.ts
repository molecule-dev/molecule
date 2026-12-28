/**
 * Codex CLI transcript reader for `@molecule/api-agent-transcript`.
 *
 * Reads both forms of a Codex CLI session into a normalized `AgentSession`:
 * the rollout log Codex keeps at `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`
 * (per-turn model, timestamps, and every file its `apply_patch` wrote), and
 * the Markdown file its `/export` → "Save to file" writes (`# Codex
 * conversation`, then `## User` / `## Assistant` / `## Activity` sections).
 *
 * @example
 * ```typescript
 * import { readFileSync } from 'node:fs'
 * import { readTranscript, setProvider } from '@molecule/api-agent-transcript'
 * import { provider } from '@molecule/api-agent-transcript-codex'
 *
 * setProvider(provider)
 * const session = readTranscript({ text: readFileSync('codex-session.md', 'utf8'), fileName: 'codex-session.md' })
 * ```
 *
 * @example
 * ```typescript
 * import { readTranscript, setProvider } from '@molecule/api-agent-transcript'
 * import { provider } from '@molecule/api-agent-transcript-codex'
 *
 * setProvider(provider)
 *
 * const text = [
 *   '# Codex conversation',
 *   'Model: gpt-6.2-sol',
 *   '',
 *   '## User',
 *   'Create notes.md and refine its heading.',
 *   '',
 *   '## Assistant',
 *   'Created notes.md.',
 *   '',
 *   '## Activity',
 *   '    file changes: Completed · 1 changes',
 *   '    Add: notes.md',
 *   '    # Notes',
 *   '',
 *   '---',
 *   '',
 *   '## Assistant (gpt-6.3-astra)',
 *   'Updated the heading.',
 *   '',
 *   '## Activity',
 *   '    *** Begin Patch',
 *   '    *** Update File: notes.md',
 *   '    @@',
 *   '    -# Notes',
 *   '    +# Field notes',
 *   '    *** End Patch',
 * ].join('\n')
 *
 * const session = readTranscript({ text, fileName: 'codex-session.md' })
 * // session.model === 'gpt-6.2-sol'
 * // session.turns[1].model === 'gpt-6.2-sol', files: [{ path: 'notes.md', kind: 'create', text: '# Notes', complete: true }]
 * // session.turns[2].model === 'gpt-6.3-astra', files: [{ path: 'notes.md', kind: 'edit', text: '# Field notes', complete: true }]
 * ```
 *
 * @example
 * ```typescript
 * // Parse a Codex CLI rollout `.jsonl` log (`session_meta`, `turn_context`, `response_item`).
 * import { readTranscript, setProvider } from '@molecule/api-agent-transcript'
 * import { provider } from '@molecule/api-agent-transcript-codex'
 *
 * setProvider(provider)
 *
 * const rollout = [
 *   JSON.stringify({
 *     timestamp: '2026-09-24T12:00:00.000Z',
 *     type: 'session_meta',
 *     payload: { cli_version: '0.156.1', timestamp: '2026-09-24T12:00:00.000Z' },
 *   }),
 *   JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.2-sol' } }),
 *   JSON.stringify({
 *     timestamp: '2026-09-24T12:00:01.000Z',
 *     type: 'response_item',
 *     payload: {
 *       type: 'message',
 *       role: 'user',
 *       content: [{ type: 'input_text', text: 'Create notes.md.' }],
 *     },
 *   }),
 *   JSON.stringify({
 *     timestamp: '2026-09-24T12:00:03.000Z',
 *     type: 'response_item',
 *     payload: {
 *       type: 'custom_tool_call',
 *       input: '*** Begin Patch\n*** Add File: notes.md\n+# Notes\n*** End Patch',
 *     },
 *   }),
 *   JSON.stringify({
 *     timestamp: '2026-09-24T12:00:04.000Z',
 *     type: 'response_item',
 *     payload: {
 *       type: 'message',
 *       role: 'assistant',
 *       content: [{ type: 'output_text', text: 'Created notes.md.' }],
 *     },
 *   }),
 * ].join('\n')
 *
 * const session = readTranscript({ text: rollout, fileName: 'rollout.jsonl' })
 * // session.format === 'codex', session.model === 'gpt-6.2-sol'
 * // session.turns[1].files[0] === { path: 'notes.md', kind: 'create', text: '# Notes', complete: true }
 * ```
 *
 * @remarks
 * - **Model and timestamp metadata:** standard `/export` Markdown omits model
 *   and times, while rollout `.jsonl` carries `turn_context.model` and per-line
 *   timestamps. When a Markdown export includes optional preamble lines
 *   (`Model: ...`, `Started: ...`) or per-turn `## Assistant (<model>)`
 *   headings, those values are extracted into `session.model`,
 *   `session.startedAt`, and `turn.model` (turn heading overrides preamble).
 * - Only the section headers `## User`, `## Assistant` (with optional model
 *   tag) and `## Activity` outside fenced code blocks split the export; the
 *   assistant's own `##` headings stay part of its reply, and trailing `---`
 *   horizontal rules between turns are stripped while mid-turn rules stay.
 * - Dropped from user turns: the context Codex injects as whole-tag blocks
 *   (`<environment_context>`, `<user_instructions>` …) and developer messages.
 * - Files: an `Add` (export) / `*** Add File` (patch) is the whole file; an
 *   `Update` contributes the lines it added. `## Activity` sections read both
 *   rendered `Add:` / `Update:` / `Delete:` output and raw `*** Begin Patch`
 *   blocks (indented or unindented), while `## User` messages are never
 *   scanned for patches. In rollout logs, patches are found wherever the call
 *   carries them: a raw `apply_patch` input, JSON arguments, or the string
 *   passed to `tools.apply_patch(...)` in code mode.
 * - Verified against Codex CLI 0.156.1's own files.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './markdown-export.js'
export * from './patch.js'
export * from './provider.js'
export * from './rollout.js'
