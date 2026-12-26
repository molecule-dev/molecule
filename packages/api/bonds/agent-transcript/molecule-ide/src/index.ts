/**
 * Molecule IDE transcript reader for `@molecule/api-agent-transcript`.
 *
 * Reads a Molecule IDE conversation — either its stored JSON
 * (`{ messages: [{ role, content, model, timestamp, hidden, toolCalls }] }`, or
 * the bare `messages` array) or a `# Molecule IDE conversation` Markdown export
 * (with `Model:` / per-turn `## Assistant (model)` attribution and optional
 * `## Activity` or diff file writes) — into a normalized `AgentSession`: the
 * person's messages, Synthase's replies with the model of each, and every file
 * written.
 *
 * @example
 * ```typescript
 * import { readFileSync } from 'node:fs'
 * import { readTranscript, setProvider } from '@molecule/api-agent-transcript'
 * import { provider } from '@molecule/api-agent-transcript-molecule-ide'
 *
 * setProvider(provider)
 * const session = readTranscript({ text: readFileSync('conversation.json', 'utf8'), fileName: 'conversation.json' })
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
