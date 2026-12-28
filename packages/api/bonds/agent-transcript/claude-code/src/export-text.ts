/**
 * Claude Code's `/export` file: the terminal rendering of the conversation as
 * plain text (verified against Claude Code 2.1.281).
 *
 * ```text
 *  ▐▛███▛█   Claude Code v2.1.281
 * ▝▜██████▀  Haiku 4.5 · Claude Max
 *
 * ❯ The user's message, wrapped at the terminal width and padded with spaces
 *   to it.
 *
 * ● The assistant's reply, markdown already rendered (a heading loses its
 *   `#`), wrapped at the terminal width.
 *
 * ● Write(notes.md)
 *   ⎿  Wrote 3 lines to notes.md
 *       1 # Notes
 *       2
 *       3 A line that runs past the width is broken mid-wo
 *         rd.
 *
 * ✻ Cooked for 5s · done 8:43 AM
 * ```
 *
 * Older versions used `>` for the user and `⏺` for the assistant; both are accepted.
 *
 * @module
 */

import type { AgentFileWrite, AgentSession, AgentTurn } from '@molecule/api-agent-transcript'

const USER = /^(?:❯|>) ?(.*)$/
const ASSISTANT = /^(?:●|⏺) ?(.*)$/
const STATUS = /^✻ /
const TOOL_CALL = /^([A-Z][A-Za-z]*)\((.*)\)\s*$/
const RESULT = /^\s*⎿\s*(.*)$/
const NUMBERED = /^\s{2,}(\d+) ?(.*)$/
const MORE = /…\s*\+?\d+ lines?|ctrl\+o to expand/
const COLLAPSED_ACTIVITY =
  /^\s*(?:Made \d+|Read \d+|Wrote \d+|Updated \d+|Edited \d+|Deleted \d+|Created \d+|Searched \d+|Ran \d+|Listed \d+|Fetched \d+|Checked \d+|Bash\(|Read\(|Write\(|Edit\(|Update\(|Grep\(|Glob\(|⎿|✻)/
const BOX_AND_SPACE_PREFIX = /^[\s\u2500-\u259F]+/
const BOX_AND_SPACE_SUFFIX = /[\s\u2500-\u259F]+$/
const KEY_VALUE_PREFIX = /^(?:[-*]\s+)?(?:\*\*|__)?[A-Za-z][A-Za-z0-9 _-]{0,30}(?:\*\*|__)?\s*:/
const DATE_OR_TIME_SEGMENT =
  /^(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[T\s]\d{1,2}:\d{2}(?::\d{2})?)?|\d{1,2}[-/]\d{1,2}[-/]\d{2,4}|\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM|UTC|GMT|Z|[+-]\d{2}:?\d{2}))?|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\s+\d{1,2}(?:,\s*\d{4})?)$/i
const CLAUDE_BANNER_PLAN =
  /\b(?:Claude\s+(?:Max|Pro|Team|Enterprise|Free|Code)|API\s+Usage(?:\s+Billing)?|Anthropic(?:\s+(?:API|Console))?|Amazon\s+Bedrock|AWS\s+Bedrock|Bedrock|Google\s+Vertex|Vertex\s+AI|Azure\s+AI\s+Foundry|Foundry)\b/i
const CLAUDE_FAMILY_BANNER_MODEL =
  /^(?:(?:Claude\s+)?(?:Opus|Sonnet|Haiku)\s+\d+(?:\.\d+)*|Claude\s+\d+(?:\.\d+)*(?:\s+(?:Opus|Sonnet|Haiku))?)(?:\s*\([^)]+\))?$/i
const CONCRETE_MODEL_ID_BANNER =
  /^(?:[a-z0-9._-]+\/)?(?:(?:[a-z]{2}\.)?(?:anthropic|openai|google|meta|deepseek|mistral|qwen)\.)?(?:claude|opus|sonnet|haiku|gpt|o\d|gemini|deepseek|llama|qwen|mistral|glm|kimi|minimax|grok|command|nova|titan|codex)[a-z0-9._:-]*\d[a-z0-9._:-]*(?:\s*\([^)]+\))?$/i

/**
 * Strip leading and trailing whitespace and terminal box-drawing / block-element
 * art (plus paired ASCII `| ... |` box borders) from a header line.
 *
 * @param line - Raw header line.
 * @returns The line with surrounding box decoration and whitespace removed.
 */
function stripHeaderDecoration(line: string): string {
  let cleaned = line.replace(BOX_AND_SPACE_PREFIX, '').replace(BOX_AND_SPACE_SUFFIX, '')
  if (/^\|.*\|$/.test(cleaned)) {
    cleaned = cleaned.slice(1, -1).trim()
  }
  return cleaned
}

/**
 * Extract the model name from a genuine Claude Code native banner line
 * (for example `▝▜██████▀  Haiku 4.5 · Claude Max`), ignoring arbitrary
 * preamble lines that merely contain a middle dot such as `2026-12-27 · 10:00`
 * or `Key: Value · Note`.
 *
 * @param headerLines - Preamble lines before the first turn.
 * @returns The banner model display name, or undefined when no native banner is present.
 */
function parseBannerModel(headerLines: string[]): string | undefined {
  const cleaned = headerLines.slice(0, 6).map(stripHeaderDecoration)
  const versionIdx = cleaned.findIndex((line) => /Claude Code v\d/i.test(line))
  for (let i = 0; i < cleaned.length; i++) {
    const line = cleaned[i]!
    if (!line || !/ · /.test(line) || /Claude Code v\d/i.test(line)) continue
    if (KEY_VALUE_PREFIX.test(line)) continue
    const [rawLeft, ...rest] = line.split(' · ')
    const left = (rawLeft ?? '').trim()
    const right = rest.join(' · ').trim()
    if (!left || !right) continue
    if (/^[~./\\]/.test(left)) continue
    if (DATE_OR_TIME_SEGMENT.test(left) || DATE_OR_TIME_SEGMENT.test(right)) continue
    if (/^done\b/i.test(right)) continue
    const nearVersion = versionIdx >= 0 && i > versionIdx && i <= versionIdx + 2
    const isConcreteModel =
      CLAUDE_FAMILY_BANNER_MODEL.test(left) || CONCRETE_MODEL_ID_BANNER.test(left)
    if (!isConcreteModel) continue
    if (versionIdx >= 0) {
      if (!nearVersion) continue
    } else if (!CLAUDE_BANNER_PLAN.test(right)) {
      continue
    }
    return left
  }
  return undefined
}

/**
 * Extract an explicit `Model: <value>` or `**Model:** <value>` header line from
 * the preamble before the first conversation turn.
 *
 * @param headerLines - Preamble lines before the first turn (capped at 12 lines).
 * @returns The extracted model identifier, or undefined when none is present.
 */
function parseHeaderModel(headerLines: string[]): string | undefined {
  for (const raw of headerLines) {
    const cleaned = stripHeaderDecoration(raw)
      .trim()
      .replace(/^[-*]\s+/, '')
      .replace(/^\*\*([^*]+)\*\*/, '$1')
      .replace(/^__([^_]+)__/, '$1')
    const match = /^model\s*:\s*(.+)$/i.exec(cleaned)
    if (!match) continue
    const value = match[1]
      .trim()
      .replace(/^(?:\*\*|__|["'`])+/, '')
      .replace(/(?:\*\*|__|["'`])+$/, '')
      .trim()
    if (value) return value
  }
  return undefined
}

/**
 * Whether a text looks like a Claude Code `/export`.
 *
 * @param text - The file's text.
 * @returns True when it carries the export's header or both of its speaker markers.
 */
export function looksLikeExportText(text: string): boolean {
  if (/^\s*[\u2500-\u259F| ]*Claude Code v\d/m.test(text.slice(0, 600))) return true
  const lines = text.split('\n')
  return lines.some((l) => /^(?:❯|>) \S/.test(l)) && lines.some((l) => /^(?:●|⏺) \S/.test(l))
}

/**
 * Re-join text the terminal wrapped: consecutive lines of one paragraph become
 * one line; a blank line ends a paragraph; list items keep their own lines.
 *
 * @param lines - The block's lines, already de-indented.
 * @returns The prose.
 */
function unwrap(lines: string[]): string {
  const out: string[] = []
  let para: string[] = []
  let inList = false
  const flush = (): void => {
    if (para.length) out.push(para.join(inList ? '\n' : ' '))
    para = []
    inList = false
  }
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '')
    if (!line.trim()) {
      flush()
      continue
    }
    const item = /^(?:[-*•]|\d+\.) /.test(line)
    if (item) {
      if (!inList) flush()
      inList = true
      para.push(line)
    } else if (inList && /^\s+\S/.test(line)) {
      para[para.length - 1] += ` ${line.trim()}`
    } else {
      if (inList) flush()
      para.push(line.trim())
    }
  }
  flush()
  return out.join('\n\n')
}

/**
 * Read the file content a `Write` / `Update` result shows.
 *
 * @param name - The tool name.
 * @param arg - The call's argument (the path).
 * @param body - The lines under the call.
 * @returns The write, or null for tools that do not write.
 */
function writeFrom(name: string, arg: string, body: string[]): AgentFileWrite | null {
  const kind =
    name === 'Write'
      ? 'create'
      : name === 'Update' || name === 'Edit' || name === 'MultiEdit'
        ? 'edit'
        : null
  if (!kind) return null
  const out: string[] = []
  let complete = true
  let last: 'kept' | 'dropped' = 'dropped'
  for (const raw of body) {
    if (MORE.test(raw)) {
      complete = false
      continue
    }
    if (RESULT.test(raw)) continue
    const m = NUMBERED.exec(raw)
    if (m) {
      let text = m[2].replace(/\s+$/, '')
      if (/No newline at end of file/.test(text)) {
        last = 'dropped'
        continue
      }
      if (kind === 'edit') {
        // Diff rows: "+added", "-removed", " context". Only what the edit put in counts.
        if (!text.startsWith('+')) {
          last = 'dropped'
          continue
        }
        text = text.slice(1)
      }
      out.push(text)
      last = 'kept'
    } else if (raw.trim() && last === 'kept') {
      // A content line broken at the terminal width continues mid-word.
      out[out.length - 1] += raw.trim()
    }
  }
  return { path: arg.trim(), kind, text: out.join('\n'), complete: complete && out.length > 0 }
}

/**
 * Read a Claude Code `/export` text.
 *
 * @param text - The export's text.
 * @returns The normalized session.
 */
export function readExportText(text: string): AgentSession {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const firstTurnIndex = lines.findIndex(
    (l) => !/^\s/.test(l) && (USER.test(l) || ASSISTANT.test(l)),
  )
  const headerEnd = firstTurnIndex < 0 ? Math.min(lines.length, 12) : Math.min(firstTurnIndex, 12)
  const headerLines = lines.slice(0, headerEnd)
  const header = headerLines.slice(0, 8).join('\n')
  const version = /Claude Code v([\d.]+)/.exec(header)?.[1]
  const headerModel = parseHeaderModel(headerLines)
  const model = headerModel ?? parseBannerModel(headerLines)

  const turns: AgentTurn[] = []
  let assistant: AgentTurn | null = null
  // The block being read: its kind, first line and the lines under it.
  let block: { kind: 'user' | 'text' | 'tool'; first: string; body: string[] } | null = null
  const closeBlock = (): void => {
    if (!block) return
    if (block.kind === 'user') {
      const body: string[] = []
      let sawBlank = false
      for (const l of block.body) {
        if (!l.trim()) {
          sawBlank = true
          body.push('')
          continue
        }
        // After a blank line, collapsed harness activity ("Made 1 edit", "Read 3 files",
        // "ctrl+o to expand", tool calls, status lines) ends the user's prompt.
        // Ordinary prose paragraphs after a blank line stay part of the prompt.
        if (sawBlank && (COLLAPSED_ACTIVITY.test(l) || MORE.test(l))) break
        sawBlank = false
        body.push(l.replace(/^ {2}/, ''))
      }
      while (body.length && !body[body.length - 1]!.trim()) body.pop()
      turns.push({
        role: 'user',
        text: unwrap([block.first, ...body]).trim(),
        files: [],
      })
      assistant = null
    } else {
      if (!assistant) {
        assistant = { role: 'assistant', text: '', model, files: [] }
        turns.push(assistant)
      }
      if (block.kind === 'tool') {
        const call = TOOL_CALL.exec(block.first)
        const w = call ? writeFrom(call[1], call[2], block.body) : null
        if (w) assistant.files.push(w)
      } else {
        const prose = unwrap([block.first, ...block.body.map((l) => l.replace(/^ {2}/, ''))])
        if (prose) assistant.text = assistant.text ? `${assistant.text}\n\n${prose}` : prose
      }
    }
    block = null
  }
  for (const line of lines) {
    const u = USER.exec(line)
    const a = u ? null : ASSISTANT.exec(line)
    if (u && !/^\s/.test(line)) {
      closeBlock()
      block = { kind: 'user', first: u[1], body: [] }
    } else if (a && !/^\s/.test(line)) {
      closeBlock()
      block = { kind: TOOL_CALL.test(a[1]) ? 'tool' : 'text', first: a[1], body: [] }
    } else if (STATUS.test(line)) {
      closeBlock()
    } else if (block) {
      block.body.push(line)
    }
  }
  closeBlock()
  return {
    format: 'claude-code',
    harness: 'Claude Code',
    harnessVersion: version,
    model,
    turns: turns.filter((t) => t.role === 'user' || t.text || t.files.length),
  }
}
