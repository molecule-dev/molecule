/**
 * Codex CLI's Markdown export (`/export` → "Save to file"; verified against
 * Codex CLI 0.156.1):
 *
 * ```markdown
 * # Codex conversation
 *
 * ## User
 *
 * The message as typed.
 *
 * ## Assistant
 *
 * The reply, markdown as written (its own `##` headings included).
 *
 * ## Activity
 *
 *     file changes: Completed · 1 changes
 *     Add: /path/notes.md
 *     # Notes
 *     …
 *     Update { move_path: None }: /path/notes.md
 *     @@ -1,2 +1,2 @@
 *     -# Notes
 *     +# Field notes
 * ```
 *
 * The export names no model and no times.
 *
 * @module
 */

import type { AgentFileWrite, AgentSession, AgentTurn } from '@molecule/api-agent-transcript'

const MODEL_TAG =
  '(?:\\s*(?:\\(([^()\\n]+)\\)|\\[([^\\[\\]\\n]+)\\]|(?:·|—|–|\\|| - )\\s*([A-Za-z0-9][A-Za-z0-9._:/-]*)))?'
const ROLE = new RegExp(`^## (User|Assistant|Activity)${MODEL_TAG}\\s*$`)

/** Optional header metadata before the first `## User` / `## Assistant` heading. */
function parseHeaderMeta(lines: string[]): { model?: string; startedAt?: string } {
  const meta: { model?: string; startedAt?: string } = {}
  for (const raw of lines) {
    const cleaned = raw
      .trim()
      .replace(/^[-*]\s+/, '')
      .replace(/^\*\*([^*]+)\*\*/, '$1')
    const kv = /^(model|started|started_at|started at|date)\s*:\s*(.+)$/i.exec(cleaned)
    if (!kv) continue
    const key = kv[1].toLowerCase()
    const val = kv[2]
      .trim()
      .replace(/^["'`]+|["'`]+$/g, '')
      .trim()
    if (!val) continue
    if (key === 'model' && !meta.model) meta.model = val
    else if (key !== 'model' && !meta.startedAt) meta.startedAt = val
  }
  return meta
}

/**
 * Whether a text is a Codex Markdown export.
 *
 * @param text - The file's text.
 * @returns True when it opens with the export's title and has a role section.
 */
export function looksLikeMarkdownExport(text: string): boolean {
  const first = text.split('\n').find((l) => l.trim())
  return (
    /^# Codex conversation\s*$/.test(first ?? '') &&
    new RegExp(`^## (User|Assistant)${MODEL_TAG}\\s*$`, 'm').test(text)
  )
}

/**
 * The files an Activity section shows being written.
 *
 * @param body - The section's lines.
 * @returns The writes.
 */
function writesOfActivity(body: string[]): AgentFileWrite[] {
  const writes: AgentFileWrite[] = []
  let cur: { path: string; kind: 'create' | 'edit'; lines: string[] } | null = null
  const close = (): void => {
    if (cur) {
      while (cur.lines.length && !cur.lines[cur.lines.length - 1].trim()) cur.lines.pop()
      writes.push({ path: cur.path, kind: cur.kind, text: cur.lines.join('\n'), complete: true })
    }
    cur = null
  }
  for (const raw of body) {
    const line = raw.replace(/^ {4}/, '')
    const add = /^Add: (.+)$/.exec(line)
    const upd = /^Update(?: \{[^}]*\})?: (.+)$/.exec(line)
    if (add || upd) {
      close()
      cur = { path: (add ?? upd)![1].trim(), kind: add ? 'create' : 'edit', lines: [] }
    } else if (/^(Delete(?: \{[^}]*\})?: |file changes: )/.test(line)) {
      close()
    } else if (cur?.kind === 'create') {
      cur.lines.push(line.replace(/\s+$/, ''))
    } else if (cur?.kind === 'edit' && line.startsWith('+') && !line.startsWith('+++')) {
      cur.lines.push(line.slice(1).replace(/\s+$/, ''))
    }
  }
  close()
  return writes
}

/**
 * Read a Codex Markdown export.
 *
 * @param text - The export's text.
 * @returns The normalized session.
 */
export function readMarkdownExport(text: string): AgentSession {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const preamble: string[] = []
  for (const line of lines) {
    if (ROLE.test(line)) break
    preamble.push(line)
  }
  const meta = parseHeaderMeta(preamble)

  const turns: AgentTurn[] = []
  const models = new Set<string>()
  let assistant: AgentTurn | null = null
  let section: { role: string; model?: string; body: string[] } | null = null
  const close = (): void => {
    if (!section) return
    const body = section.body.join('\n').trim()
    if (section.role === 'User') {
      if (body) turns.push({ role: 'user', text: body, files: [] })
      assistant = null
    } else {
      const turnModel = section.model ?? meta.model
      if (turnModel) models.add(turnModel)
      if (!assistant || (section.role === 'Assistant' && assistant.model !== turnModel)) {
        assistant = {
          role: 'assistant',
          text: '',
          files: [],
          ...(turnModel ? { model: turnModel } : {}),
        }
        turns.push(assistant)
      }
      if (section.role === 'Assistant') {
        if (body) assistant.text = assistant.text ? `${assistant.text}\n\n${body}` : body
      } else {
        assistant.files.push(...writesOfActivity(section.body))
      }
    }
    section = null
  }
  for (const line of lines) {
    const m = ROLE.exec(line)
    if (m) {
      close()
      const headingModel = (m[2] ?? m[3] ?? m[4])?.trim()
      section = { role: m[1], ...(headingModel ? { model: headingModel } : {}), body: [] }
    } else if (section) {
      section.body.push(line)
    }
  }
  close()
  const sessionModel = meta.model ?? (models.size === 1 ? [...models][0] : undefined)
  return {
    format: 'codex',
    harness: 'Codex CLI',
    ...(sessionModel ? { model: sessionModel } : {}),
    ...(meta.startedAt ? { startedAt: meta.startedAt } : {}),
    turns: turns.filter((t) => t.role === 'user' || t.text || t.files.length),
  }
}
