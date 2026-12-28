/**
 * Molecule IDE's Markdown conversation export:
 *
 * ```markdown
 * # Molecule IDE conversation
 *
 * Model: gpt-5.4-mini
 *
 * ## User
 *
 * The prompt as typed.
 *
 * ---
 *
 * ## Assistant
 *
 * The reply, with optional per-turn model tag (`## Assistant (model-id)` or
 * `## Assistant · model-id`) and optional `## Activity` file write blocks.
 * ```
 *
 * @module
 */

import type { AgentFileWrite, AgentSession, AgentTurn } from '@molecule/api-agent-transcript'

/** Messages the platform sends on its own; they are not user prompts. */
const PLATFORM_MESSAGE = /^\s*\[(auto-continue|project-context)\]/

const TITLE = /^#\s+Molecule IDE (?:conversation|transcript|chat|session)\b/i
const MODEL_TAG =
  '(?:\\s*(?:\\(([^()\\n]+)\\)|\\[([^\\[\\]\\n]+)\\]|(?:·|—|–|\\|| - )\\s*([A-Za-z0-9][A-Za-z0-9._:/-]*)))?'
const SECTION_HEADING = new RegExp(`^##\\s+(User|Assistant|Activity)${MODEL_TAG}\\s*:?\\s*$`, 'i')

interface FencedLine {
  line: string
  fenced: boolean
}

/** Track fenced code blocks so headings inside code blocks never split turns. */
function withFences(text: string): FencedLine[] {
  let fence: string | null = null
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => {
      const match = /^\s*(`{3,}|~{3,})/.exec(line)
      const wasFenced = fence !== null
      if (match) {
        if (fence === null) fence = match[1][0]
        else if (match[1][0] === fence) fence = null
      }
      return { line, fenced: wasFenced || Boolean(match) }
    })
}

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

/** Extract added lines from fenced `diff` / `patch` blocks inside an assistant turn. */
function extractDiffWrites(body: string): AgentFileWrite[] {
  const writes: AgentFileWrite[] = []
  const fenceRe = /```(?:diff|patch)\n([\s\S]*?)```/gi
  let match: RegExpExecArray | null
  while ((match = fenceRe.exec(body)) !== null) {
    let currentPath = ''
    let added: string[] = []
    const flush = (): void => {
      if (currentPath && added.length > 0) {
        writes.push({ path: currentPath, kind: 'edit', text: added.join('\n'), complete: false })
      }
      added = []
    }
    for (const line of match[1].split('\n')) {
      const plusFile = /^\+\+\+\s+(?:b\/)?(.+?)\s*$/.exec(line)
      if (plusFile) {
        flush()
        currentPath = plusFile[1] === '/dev/null' ? '' : plusFile[1]
        continue
      }
      if (line.startsWith('--- ') || line.startsWith('@@ ')) continue
      if (line.startsWith('+') && !line.startsWith('+++')) added.push(line.slice(1))
    }
    flush()
  }
  return writes
}

/**
 * Strip a trailing unindented Markdown horizontal-rule separator (`---`) from
 * raw Activity lines without touching 4-space indented file content lines.
 *
 * @param body - The section's raw lines.
 * @returns The lines without a trailing unindented separator.
 */
function trimTrailingActivitySeparator(body: string[]): string[] {
  const lines = [...body]
  while (lines.length > 0 && !lines[lines.length - 1].trim()) lines.pop()
  if (lines.length > 0 && /^-{3,}\s*$/.test(lines[lines.length - 1])) {
    lines.pop()
    while (lines.length > 0 && !lines[lines.length - 1].trim()) lines.pop()
  }
  return lines
}

/** Extract file writes from an optional `## Activity` section. */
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
  for (const raw of trimTrailingActivitySeparator(body)) {
    const line = raw.replace(/^ {4}/, '')
    const add = /^(?:Add|write_file):\s*(.+)$/.exec(line)
    const upd = /^(?:Update(?: \{[^}]*\})?|edit_file):\s*(.+)$/.exec(line)
    if (add || upd) {
      close()
      cur = { path: (add ?? upd)![1].trim(), kind: add ? 'create' : 'edit', lines: [] }
    } else if (/^(?:Delete(?: \{[^}]*\})?: |file changes: )/.test(line)) {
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
 * Whether a text is a Molecule IDE Markdown export.
 *
 * @param text - The file's text.
 * @returns True when it opens with `# Molecule IDE conversation` and has a role section.
 */
export function looksLikeMarkdownExport(text: string): boolean {
  const lines = withFences(text)
  const first = lines.find((entry) => entry.line.trim())?.line
  if (!first || !TITLE.test(first)) return false
  return lines.some(
    (entry) =>
      !entry.fenced && SECTION_HEADING.test(entry.line) && !/^##\s+Activity\b/i.test(entry.line),
  )
}

/**
 * Read a Molecule IDE Markdown export into a normalized {@link AgentSession}.
 *
 * @param text - The Markdown export text.
 * @returns The normalized session (`format: 'molecule-ide'`, `harness: 'Molecule IDE'`).
 * @throws {Error} When the text is not a Molecule IDE Markdown export.
 */
export function readMarkdownExport(text: string): AgentSession {
  if (!looksLikeMarkdownExport(text)) {
    throw new Error(
      'Not a Molecule IDE Markdown export: expected "# Molecule IDE conversation" with ## User / ## Assistant sections.',
    )
  }
  const fencedLines = withFences(text)
  const preamble: string[] = []
  for (const entry of fencedLines) {
    if (!entry.fenced && SECTION_HEADING.test(entry.line)) break
    if (!entry.fenced) preamble.push(entry.line)
  }
  const meta = parseHeaderMeta(preamble)

  const turns: AgentTurn[] = []
  const models = new Set<string>()
  let currentAssistant: AgentTurn | null = null
  let section: { role: 'user' | 'assistant' | 'activity'; model?: string; body: string[] } | null =
    null

  const close = (): void => {
    if (!section) return
    const body = section.body
      .join('\n')
      .trim()
      .replace(/(?:^|\n+)-{3,}\s*$/, '')
      .trim()
    if (section.role === 'user') {
      currentAssistant = null
      if (body && !PLATFORM_MESSAGE.test(body)) {
        turns.push({ role: 'user', text: body, files: [] })
      }
    } else if (section.role === 'assistant') {
      const turnModel = section.model ?? meta.model
      if (turnModel) models.add(turnModel)
      const files = body ? extractDiffWrites(body) : []
      if (
        !currentAssistant ||
        (turnModel && currentAssistant.model && currentAssistant.model !== turnModel)
      ) {
        currentAssistant = {
          role: 'assistant',
          text: '',
          ...(turnModel ? { model: turnModel } : {}),
          files: [],
        }
        turns.push(currentAssistant)
      } else if (turnModel) {
        currentAssistant.model ??= turnModel
      }
      if (body) {
        currentAssistant.text = currentAssistant.text ? `${currentAssistant.text}\n\n${body}` : body
      }
      currentAssistant.files.push(...files)
    } else {
      const writes = writesOfActivity(section.body)
      if (writes.length > 0) {
        if (!currentAssistant) {
          const turnModel = meta.model
          if (turnModel) models.add(turnModel)
          currentAssistant = {
            role: 'assistant',
            text: '',
            ...(turnModel ? { model: turnModel } : {}),
            files: [],
          }
          turns.push(currentAssistant)
        }
        currentAssistant.files.push(...writes)
      }
    }
    section = null
  }

  for (const { line, fenced } of fencedLines) {
    const match = fenced ? null : SECTION_HEADING.exec(line)
    if (match) {
      close()
      const kind = match[1].toLowerCase() as 'user' | 'assistant' | 'activity'
      const model = (match[2] ?? match[3] ?? match[4] ?? '').trim() || undefined
      section = { role: kind, model, body: [] }
    } else if (section) {
      section.body.push(line)
    }
  }
  close()

  return {
    format: 'molecule-ide',
    harness: 'Molecule IDE',
    ...(models.size === 1 ? { model: [...models][0] } : {}),
    ...(meta.startedAt ? { startedAt: meta.startedAt } : {}),
    turns: turns.filter((t) => t.role === 'user' || t.text || t.files.length),
  }
}
