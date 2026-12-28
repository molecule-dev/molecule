/**
 * Molecule IDE transcript reader for `@molecule/api-agent-transcript`.
 *
 * Reads a Molecule IDE conversation, either its stored JSON
 * (`{ messages: [{ role, content, model, timestamp, hidden, toolCalls }] }`, or
 * the bare `messages` array) or a `# Molecule IDE conversation` Markdown export
 * (with `Model:` / per-turn `## Assistant (model)` attribution and optional
 * `## Activity` or fenced `diff` file writes), into a normalized `AgentSession`:
 * the person's messages, Synthase's replies with the model of each, and every
 * file written.
 *
 * @example
 * ```typescript
 * // Parse a stored Molecule IDE conversation JSON file.
 * import { readTranscript, setProvider } from '@molecule/api-agent-transcript'
 * import { provider } from '@molecule/api-agent-transcript-molecule-ide'
 *
 * setProvider(provider)
 *
 * const json = JSON.stringify({
 *   projectId: 'proj_123',
 *   createdAt: '2026-09-24T12:00:00.000Z',
 *   messages: [
 *     { role: 'user', content: 'Create notes.md.', timestamp: '2026-09-24T12:00:01.000Z' },
 *     {
 *       role: 'assistant',
 *       model: 'gpt-6.2-sol',
 *       content: 'Created notes.md.',
 *       timestamp: '2026-09-24T12:00:05.000Z',
 *       toolCalls: [
 *         { name: 'write_file', input: { path: 'notes.md', content: '# Notes\n' } },
 *       ],
 *     },
 *   ],
 * })
 *
 * const session = readTranscript({ text: json, fileName: 'conversation.json' })
 * // session.format === 'molecule-ide', session.model === 'gpt-6.2-sol'
 * // session.turns[1].files[0] === { path: 'notes.md', kind: 'create', text: '# Notes\n', complete: true }
 * ```
 *
 * @example
 * ```typescript
 * // Parse a `# Molecule IDE conversation` Markdown export with Activity file writes.
 * import { readTranscript, setProvider } from '@molecule/api-agent-transcript'
 * import { provider } from '@molecule/api-agent-transcript-molecule-ide'
 *
 * setProvider(provider)
 *
 * const md = [
 *   '# Molecule IDE conversation',
 *   'Model: gpt-6.2-sol',
 *   'Started: 2026-09-24T12:00:00.000Z',
 *   '',
 *   '## User',
 *   'Create notes.md and update its title.',
 *   '',
 *   '## Assistant',
 *   'Created notes.md.',
 *   '',
 *   '## Activity',
 *   '    Add: notes.md',
 *   '    # Notes',
 *   '',
 *   '---',
 *   '',
 *   '## Assistant (gpt-6.3-astra)',
 *   'Updated the title.',
 *   '',
 *   '## Activity',
 *   '    Update: notes.md',
 *   '    -# Notes',
 *   '    +# Field notes',
 * ].join('\n')
 *
 * const session = readTranscript({ text: md, fileName: 'conversation.md' })
 * // session.turns[1]: { role: 'assistant', model: 'gpt-6.2-sol', files: [{ path: 'notes.md', kind: 'create', text: '# Notes', complete: true }] }
 * // session.turns[2]: { role: 'assistant', model: 'gpt-6.3-astra', files: [{ path: 'notes.md', kind: 'edit', text: '# Field notes', complete: true }] }
 * ```
 *
 * @remarks
 * - Dropped: messages the platform sends on its own (`hidden: true`,
 *   `[auto-continue]`, `[project-context]`) and `system` rows (cards shown to
 *   the user). A user turn is only what a person typed.
 * - Consecutive assistant turns from different models stay separate so per-turn
 *   model attribution is preserved.
 * - A stored row may elide a long file's content (`[elided N chars; the file
 *   is on disk]`); that write is kept with `text: ''` and `complete: false`.
 * - `detect()` claims only JSON with Molecule's own markers (tool calls with a
 *   name and input, content `blocks`, or the row's `projectId` / `aiContext`)
 *   or Markdown opening with `# Molecule IDE conversation` and `## User` /
 *   `## Assistant` headings, so it never mistakes a generic chat log for one.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './conversation.js'
export * from './markdown-export.js'
export * from './provider.js'
