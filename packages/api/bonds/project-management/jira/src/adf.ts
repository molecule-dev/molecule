/**
 * Plain text ↔ Atlassian Document Format (ADF), the rich-text JSON Jira's v3
 * API uses for issue descriptions and comments.
 *
 * Text → ADF: blank lines separate paragraphs; a single line break becomes a
 * `hardBreak`. ADF → text: paragraphs and other blocks are separated by a
 * blank line, lists become `- item` / `1. item` lines, and inline nodes
 * (mentions, emoji, links, dates, statuses) become their visible text — so a
 * text written through this bond reads back unchanged.
 *
 * @see https://developer.atlassian.com/cloud/jira/platform/apis/document/structure/
 *
 * @module
 */

/** One ADF node. */
export interface AdfNode {
  /** The node type (`paragraph`, `text`, `hardBreak`, `bulletList`, …). */
  type: string
  /** The text of a `text` node. */
  text?: string
  /** The node's attributes. */
  attrs?: Record<string, unknown>
  /** The child nodes. */
  content?: AdfNode[]
}

/** An ADF document: the root node Jira stores. */
export interface AdfDocument {
  /** Always `'doc'`. */
  type: 'doc'
  /** Always `1`. */
  version: 1
  /** The top-level blocks. */
  content: AdfNode[]
}

/** How deep a document is walked; deeper nodes are ignored (a bound, not a real limit). */
const MAX_DEPTH = 64

/** A blank line (possibly holding spaces or tabs) and any blank lines after it. */
const PARAGRAPH_BREAK = /\n(?:[ \t]*\n)+/

/**
 * Converts plain text to an ADF document.
 * @param text - The text; `\r\n` and `\r` line endings are accepted.
 * @returns The document: one paragraph per blank-line-separated block, with
 *   a `hardBreak` for each line break inside a block. Blank text gives a
 *   document with no content.
 */
export const textToAdf = (text: string): AdfDocument => {
  const normalized = text.replace(/\r\n?/g, '\n').replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, '')
  const content: AdfNode[] = []
  if (normalized.trim() !== '') {
    for (const block of normalized.split(PARAGRAPH_BREAK)) {
      const inline: AdfNode[] = []
      block.split('\n').forEach((line, index) => {
        if (index > 0) inline.push({ type: 'hardBreak' })
        if (line !== '') inline.push({ type: 'text', text: line })
      })
      content.push({ type: 'paragraph', content: inline })
    }
  }
  return { type: 'doc', version: 1, content }
}

/**
 * Whether a value is a non-null, non-array object.
 * @param value - The value.
 * @returns `true` for an object.
 */
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Reads a node's children.
 * @param node - The node.
 * @returns The child nodes (empty when absent).
 */
const childrenOf = (node: Record<string, unknown>): unknown[] =>
  Array.isArray(node.content) ? node.content : []

/**
 * Reads a string attribute.
 * @param node - The node.
 * @param key - The attribute.
 * @returns The value, or `''` when absent.
 */
const attr = (node: Record<string, unknown>, key: string): string => {
  const value = isObject(node.attrs) ? node.attrs[key] : undefined
  return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : ''
}

/**
 * Renders a `date` node's timestamp (Unix milliseconds) as `YYYY-MM-DD`.
 * @param node - The date node.
 * @returns The date, or `''` when the timestamp is unreadable.
 */
const dateText = (node: Record<string, unknown>): string => {
  const raw = attr(node, 'timestamp')
  const ms = Number(raw)
  if (raw === '' || !Number.isFinite(ms)) return ''
  const date = new Date(ms)
  return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10)
}

/**
 * Renders inline content (the children of a paragraph or heading).
 * @param nodes - The inline nodes.
 * @param depth - The current depth.
 * @returns The text.
 */
const inlineText = (nodes: unknown[], depth: number): string => {
  if (depth > MAX_DEPTH) return ''
  let out = ''
  for (const node of nodes) {
    if (!isObject(node)) continue
    switch (node.type) {
      case 'text':
        out += typeof node.text === 'string' ? node.text : ''
        break
      case 'hardBreak':
        out += '\n'
        break
      case 'mention':
      case 'status':
        out += attr(node, 'text')
        break
      case 'emoji':
        out += attr(node, 'text') || attr(node, 'shortName')
        break
      case 'inlineCard':
        out += attr(node, 'url')
        break
      case 'date':
        out += dateText(node)
        break
      default:
        out += typeof node.text === 'string' ? node.text : inlineText(childrenOf(node), depth + 1)
    }
  }
  return out
}

/**
 * Indents every line after the first.
 * @param text - The text.
 * @param indent - The indentation.
 * @returns The indented text.
 */
const hangingIndent = (text: string, indent: string): string => text.split('\n').join(`\n${indent}`)

/**
 * Renders a list's items, one marker per item.
 * @param node - The list node.
 * @param depth - The current depth.
 * @returns The list text.
 */
const listText = (node: Record<string, unknown>, depth: number): string => {
  const ordered = node.type === 'orderedList'
  const order = Number(attr(node, 'order'))
  const start = ordered && Number.isInteger(order) && order >= 0 ? order : 1
  const lines: string[] = []
  childrenOf(node).forEach((item, index) => {
    if (!isObject(item)) return
    let marker = '- '
    if (ordered) marker = `${start + index}. `
    else if (item.type === 'taskItem') marker = attr(item, 'state') === 'DONE' ? '- [x] ' : '- [ ] '
    const body =
      item.type === 'taskItem' || item.type === 'decisionItem'
        ? inlineText(childrenOf(item), depth + 1)
        : blocksText(childrenOf(item), depth + 1, '\n')
    lines.push(marker + hangingIndent(body, ' '.repeat(marker.length)))
  })
  return lines.join('\n')
}

/**
 * Renders one block node.
 * @param node - The block node.
 * @param depth - The current depth.
 * @returns The block's text (`''` for a block with no text, such as media).
 */
const blockText = (node: unknown, depth: number): string => {
  if (!isObject(node) || depth > MAX_DEPTH) return ''
  switch (node.type) {
    case 'paragraph':
    case 'heading':
      return inlineText(childrenOf(node), depth + 1)
    case 'codeBlock':
      return childrenOf(node)
        .map((child) => (isObject(child) && typeof child.text === 'string' ? child.text : ''))
        .join('')
    case 'bulletList':
    case 'orderedList':
    case 'taskList':
    case 'decisionList':
      return listText(node, depth)
    case 'blockquote': {
      const quoted = blocksText(childrenOf(node), depth + 1, '\n\n')
      if (quoted === '') return ''
      return quoted
        .split('\n')
        .map((line) => (line === '' ? '>' : `> ${line}`))
        .join('\n')
    }
    case 'rule':
      return '---'
    case 'table':
      return childrenOf(node)
        .map((row) =>
          isObject(row)
            ? childrenOf(row)
                .map((cell) =>
                  isObject(cell) ? blocksText(childrenOf(cell), depth + 2, ' ').trim() : '',
                )
                .join(' | ')
            : '',
        )
        .filter((row) => row !== '')
        .join('\n')
    case 'expand':
    case 'nestedExpand': {
      const title = attr(node, 'title')
      const body = blocksText(childrenOf(node), depth + 1, '\n\n')
      return [title, body].filter((part) => part !== '').join('\n\n')
    }
    case 'blockCard':
    case 'embedCard':
      return attr(node, 'url')
    case 'media':
    case 'mediaSingle':
    case 'mediaGroup':
      return ''
    default:
      if (typeof node.text === 'string') return node.text
      return isInlineOnly(childrenOf(node))
        ? inlineText(childrenOf(node), depth + 1)
        : blocksText(childrenOf(node), depth + 1, '\n\n')
  }
}

/** Node types that only ever appear inline. */
const INLINE_TYPES = new Set([
  'text',
  'hardBreak',
  'mention',
  'emoji',
  'inlineCard',
  'date',
  'status',
  'mediaInline',
  'placeholder',
])

/**
 * Whether every child of an unknown node is inline — a known inline type or
 * a leaf carrying `text` — so it renders as one run of text rather than
 * separate blocks.
 * @param nodes - The children.
 * @returns `true` when all children are inline.
 */
const isInlineOnly = (nodes: unknown[]): boolean =>
  nodes.length > 0 &&
  nodes.every(
    (node) =>
      isObject(node) && (INLINE_TYPES.has(String(node.type)) || typeof node.text === 'string'),
  )

/**
 * Renders a run of blocks, dropping empty ones.
 * @param nodes - The blocks.
 * @param depth - The current depth.
 * @param separator - What goes between blocks.
 * @returns The text.
 */
const blocksText = (nodes: unknown[], depth: number, separator: string): string =>
  nodes
    .map((node) => blockText(node, depth))
    .filter((text) => text.trim() !== '')
    .join(separator)

/**
 * Converts an ADF document (or any ADF node) to plain text. Empty paragraphs
 * are dropped, so the blank lines a Jira editor leaves read back as one
 * paragraph break.
 * @param value - The ADF value Jira returned; a plain string (an older API
 *   shape) is returned as-is, and anything else gives `''`.
 * @returns The text.
 */
export const adfToText = (value: unknown): string => {
  if (typeof value === 'string') return value
  if (!isObject(value)) return ''
  if (value.type === 'doc') return blocksText(childrenOf(value), 1, '\n\n')
  return blockText(value, 1)
}
