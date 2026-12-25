/**
 * A plain Markdown or text chat: turns introduced by a speaker marker in one
 * of three styles — a heading (`## User`), a bold label (`**User:**`, text
 * may follow on the same line) or a plain label at the start of a line
 * (`User: …`).
 *
 * This is the reader of last resort, for chats saved by hand, by a harness
 * with no reader of its own, or by a chat web app's copy button. It never
 * guesses at a format: the file must hold at least one user marker AND one
 * assistant marker, and only the style of the file's first marker splits
 * turns, so a `Model:` line or `## Assistant notes` heading inside a reply
 * cannot start a new turn in a file that uses another style. Markers inside
 * fenced code blocks are ignored.
 *
 * @module
 */

import type {
  AgentFileWrite,
  AgentSession,
  AgentTurn,
  AgentTurnRole,
} from '@molecule/api-agent-transcript'

/** Names that mark the person. */
export const USER_NAMES = ['user', 'human', 'you', 'me'] as const

/** Names that mark the assistant. */
export const ASSISTANT_NAMES = [
  'assistant',
  'ai',
  'bot',
  'model',
  'agent',
  'claude',
  'chatgpt',
  'gpt',
  'gemini',
  'copilot',
  'cursor',
] as const

type Style = 'heading' | 'bold' | 'plain'

const NAME = `(${[...USER_NAMES, ...ASSISTANT_NAMES].join('|')})`
const MODEL_TAG =
  '(?:\\s*(?:\\(([^()\\n]+)\\)|\\[([^\\[\\]\\n]+)\\]|(?:·|—|–|\\|| - )\\s*([A-Za-z0-9][A-Za-z0-9._:/-]*)))?'
const PATTERNS: Record<Style, RegExp> = {
  heading: new RegExp(`^#{1,4}\\s+${NAME}${MODEL_TAG}\\s*:?\\s*$`, 'i'),
  bold: new RegExp(`^\\*\\*${NAME}(?:\\s*\\(([^()\\n]+)\\))?(?::\\*\\*|\\*\\*:?)\\s*(.*)$`, 'i'),
  plain: new RegExp(`^${NAME}(?:\\s*\\(([^()\\n]+)\\))?:\\s*(.*)$`, 'i'),
}
const STYLES: Style[] = ['heading', 'bold', 'plain']

/** A marker found on a line. */
interface Marker {
  style: Style
  role: AgentTurnRole
  model?: string
  rest: string
}

/** Optional metadata found before the first speaker turn. */
interface HeaderMeta {
  model?: string
  harness?: string
  startedAt?: string
}

/**
 * The speaker marker on a line, if any.
 *
 * @param line - The line.
 * @param only - Only this style counts, when given.
 * @returns The marker, or `null`.
 */
function markerOf(line: string, only?: Style): Marker | null {
  for (const style of only ? [only] : STYLES) {
    const m = PATTERNS[style].exec(line)
    if (!m) continue
    const name = m[1].toLowerCase()
    const role: AgentTurnRole = (USER_NAMES as readonly string[]).includes(name)
      ? 'user'
      : 'assistant'
    if (style === 'heading') {
      const model = (m[2] ?? m[3] ?? m[4] ?? '').trim() || undefined
      return { style, role, model, rest: '' }
    }
    const model = (m[2] ?? '').trim() || undefined
    return { style, role, model, rest: (m[3] ?? '').trim() }
  }
  return null
}

/**
 * Parses optional `Model:`, `Harness:`, and `Date:`/`Started:` header metadata
 * from lines preceding the first speaker turn (plain lines, list items, bold
 * labels, or YAML front matter).
 *
 * @param lines - Non-fenced lines before the first turn.
 * @returns Extracted metadata, if any.
 */
function parseHeaderMeta(lines: string[]): HeaderMeta {
  const meta: HeaderMeta = {}
  for (const raw of lines) {
    const cleaned = raw
      .trim()
      .replace(/^[-*]\s+/, '')
      .replace(/^\*\*([^*]+)\*\*/, '$1')
    const kv = /^(model|harness|tool|started|started_at|date)\s*:\s*(.+)$/i.exec(cleaned)
    if (!kv) continue
    const key = kv[1].toLowerCase()
    const val = kv[2]
      .trim()
      .replace(/^["'`]+|["'`]+$/g, '')
      .trim()
    if (!val) continue
    if (key === 'model' && !meta.model) meta.model = val
    else if ((key === 'harness' || key === 'tool') && !meta.harness) meta.harness = val
    else if ((key === 'started' || key === 'started_at' || key === 'date') && !meta.startedAt)
      meta.startedAt = val
  }
  return meta
}

/**
 * Extracts file edits from fenced `diff` / `patch` blocks inside an assistant turn.
 *
 * @param body - Turn text.
 * @returns File write records for added lines in unified diffs.
 */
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
      if (line.startsWith('+') && !line.startsWith('+++')) {
        added.push(line.slice(1))
      }
    }
    flush()
  }
  return writes
}

/**
 * The lines outside fenced code blocks, with their fence state.
 *
 * @param text - The text.
 * @returns Each line and whether it is inside a fence.
 */
function withFences(text: string): Array<{ line: string; fenced: boolean }> {
  let fence: string | null = null
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => {
      const f = /^\s*(`{3,}|~{3,})/.exec(line)
      const wasFenced = fence !== null
      if (f) {
        if (fence === null) fence = f[1][0]
        else if (f[1][0] === fence) fence = null
      }
      return { line, fenced: wasFenced || !!f }
    })
}

/**
 * The marker style a text uses: the style of the first speaker marker that
 * belongs to a style having BOTH at least one user marker and at least one
 * assistant marker.
 *
 * Checking complete styles avoids misclassifying a document whose preamble
 * carries a plain metadata line like `Model: deepseek-chat` before `## User` /
 * `## Assistant` turns.
 *
 * @param text - The text.
 * @returns The style, or `null` when the text is not a chat.
 */
export function chatStyleOf(text: string): Style | null {
  const lines = withFences(text).filter((l) => !l.fenced)
  const validStyles = new Set<Style>()
  for (const style of STYLES) {
    const roles = new Set(lines.map((l) => markerOf(l.line, style)?.role).filter(Boolean))
    if (roles.has('user') && roles.has('assistant')) validStyles.add(style)
  }
  if (validStyles.size === 0) return null
  for (const { line } of lines) {
    for (const style of STYLES) {
      if (!validStyles.has(style)) continue
      if (markerOf(line, style)) return style
    }
  }
  return null
}

/**
 * Whether a text is a Markdown / plain-text chat.
 *
 * @param text - The file's text.
 * @returns True when it has user and assistant markers in one style.
 */
export function looksLikeMarkdownChat(text: string): boolean {
  return chatStyleOf(text) !== null
}

/**
 * Read a Markdown / plain-text chat.
 *
 * @param text - The chat's text.
 * @returns The normalized session.
 * @throws {Error} When the text is not a chat.
 */
export function readMarkdownChat(text: string): AgentSession {
  const style = chatStyleOf(text)
  if (!style) throw new Error('Not a Markdown chat: no user and assistant speaker markers.')
  const turns: AgentTurn[] = []
  const preamble: string[] = []
  const models = new Set<string>()
  let seenTurn = false
  let current: { role: AgentTurnRole; model?: string; body: string[] } | null = null
  const fencedLines = withFences(text)
  for (const { line, fenced } of fencedLines) {
    if (!fenced && markerOf(line, style)) break
    if (!fenced) preamble.push(line)
  }
  const meta = parseHeaderMeta(preamble)
  const close = (): void => {
    if (!current) return
    const body = current.body.join('\n').trim()
    if (body) {
      const turnModel = current.role === 'assistant' ? (current.model ?? meta.model) : undefined
      if (turnModel) models.add(turnModel)
      const files = current.role === 'assistant' ? extractDiffWrites(body) : []
      const last = turns[turns.length - 1]
      if (last && last.role === current.role && last.model === turnModel) {
        last.text = `${last.text}\n\n${body}`
        last.files.push(...files)
      } else {
        turns.push({
          role: current.role,
          text: body,
          ...(turnModel ? { model: turnModel } : {}),
          files,
        })
      }
    }
    current = null
  }
  for (const { line, fenced } of fencedLines) {
    const m = fenced ? null : markerOf(line, style)
    if (m) {
      seenTurn = true
      close()
      current = { role: m.role, model: m.model, body: m.rest ? [m.rest] : [] }
    } else if (seenTurn && current) {
      current.body.push(line)
    }
  }
  close()
  // A `---` rule between turns belongs to the file's layout, not the message.
  for (const t of turns) t.text = t.text.replace(/\n+-{3,}\s*$/, '').trim()
  const model = models.size === 1 ? [...models][0] : meta.model
  return {
    format: 'markdown-chat',
    harness: meta.harness ?? 'Markdown chat',
    ...(model ? { model } : {}),
    ...(meta.startedAt ? { startedAt: meta.startedAt } : {}),
    turns,
  }
}
