/**
 * Mapping between a page body in storage format and `DocumentBlock`s, in both
 * directions.
 *
 * @module
 */

import type { DocumentBlock } from '@molecule/api-documents'

import { isRecord } from './client.js'
import type { StorageElement, StorageNode } from './storage.js'
import {
  cdata,
  escapeStorageText,
  isBlank,
  isElement,
  joinText,
  parseStorage,
  startTag,
  StorageParseError,
  textOf,
} from './storage.js'

/** The block types written from `text` alone (plus `divider`, which takes none). */
export const CONFLUENCE_TEXT_BLOCK_TYPES: readonly string[] = [
  'paragraph',
  'heading_1',
  'heading_2',
  'heading_3',
  'heading_4',
  'heading_5',
  'heading_6',
  'bulleted_list_item',
  'numbered_list_item',
  'quote',
  'callout',
  'code',
]

/** The macros read as a `callout` block; a new callout is an `info` panel. */
export const CONFLUENCE_CALLOUT_MACROS: readonly string[] = [
  'info',
  'note',
  'tip',
  'warning',
  'panel',
]

/** One block's storage format, and the list it must sit in. */
export interface StoragePiece {
  /** `ul` / `ol` for a list item (its `<li>` goes inside that list). */
  list?: 'ul' | 'ol'
  /** One storage-format element: an `<li>` for a list item, a top-level element otherwise. */
  storage: string
}

const HEADING_TAG = /^h([1-6])$/
const HEADING_TYPE = /^heading_([1-6])$/

/**
 * The name of a macro (`ac:name`), trimmed and lower-cased.
 * @param element - An `ac:structured-macro` (or legacy `ac:macro`).
 * @returns The macro name (`''` when it has none).
 */
const macroName = (element: StorageElement): string =>
  (element.attributes['ac:name'] ?? '').trim().toLowerCase()

/**
 * Finds the first child element of a name.
 * @param element - The parent.
 * @param name - The child's tag name.
 * @returns The child, if any.
 */
const childNamed = (element: StorageElement, name: string): StorageElement | undefined =>
  element.children.find((child): child is StorageElement => isElement(child, name))

/**
 * The block type an element reads as. A list item reads as `li`: the list
 * around it decides between `bulleted_list_item` and `numbered_list_item`.
 * Elements without a named type read as their tag name (`table`, `pre`,
 * `ac:layout`, …), and macros as `macro:<name>` (`macro:toc`).
 *
 * @param element - A top-level element (or an `li`).
 * @returns The block type.
 */
export const blockTypeOf = (element: StorageElement): string => {
  const { name } = element
  const heading = HEADING_TAG.exec(name)
  if (heading) return `heading_${heading[1]}`
  switch (name) {
    case 'p':
      return 'paragraph'
    case 'blockquote':
      return 'quote'
    case 'hr':
      return 'divider'
    case 'ac:structured-macro':
    case 'ac:macro': {
      const macro = macroName(element)
      if (macro === 'code') return 'code'
      if (CONFLUENCE_CALLOUT_MACROS.includes(macro)) return 'callout'
      return macro ? `macro:${macro}` : name
    }
    default:
      return name
  }
}

/**
 * The text of a macro parameter (`<ac:parameter ac:name="language">ts</ac:parameter>`).
 * @param element - The macro.
 * @param parameter - The parameter name.
 * @returns The trimmed value, or `undefined` when absent or blank.
 */
const macroParameter = (element: StorageElement, parameter: string): string | undefined => {
  const found = element.children.find(
    (child): child is StorageElement =>
      isElement(child, 'ac:parameter') && child.attributes['ac:name'] === parameter,
  )
  const value = found ? joinText(found.children).trim() : ''
  return value || undefined
}

/**
 * The text an element shows, as reads report it: a code macro's code, a
 * callout's body, a list item without its nested lists, and for other
 * elements their plain text.
 *
 * @param element - The element.
 * @returns The plain text; `undefined` for a divider, and for a block that is
 *   not a text type and shows no text (an image).
 */
export const elementText = (element: StorageElement): string | undefined => {
  const type = blockTypeOf(element)
  if (type === 'divider') return undefined
  if (type === 'code') return joinText(childNamed(element, 'ac:plain-text-body')?.children ?? [])
  if (type === 'callout') return joinText(childNamed(element, 'ac:rich-text-body')?.children ?? [])
  if (type === 'li') {
    return joinText(
      element.children.filter((child) => !isElement(child, 'ul') && !isElement(child, 'ol')),
    )
  }
  const text = textOf(element)
  return CONFLUENCE_TEXT_BLOCK_TYPES.includes(type) || text !== '' ? text : undefined
}

/**
 * Builds the `DocumentBlock` for one element of a page body.
 * @param source - The page body.
 * @param element - The element.
 * @param type - The block type.
 * @returns The block, with the element's storage format as `raw`.
 */
const readBlock = (source: string, element: StorageElement, type: string): DocumentBlock => {
  const text = elementText(element)
  const language = type === 'code' ? macroParameter(element, 'language') : undefined
  return {
    type,
    ...(text !== undefined ? { text } : {}),
    ...(language ? { language } : {}),
    raw: { storage: source.slice(element.start, element.end) },
  }
}

/**
 * Reads a page body into its top-level blocks, in order. A `<ul>` / `<ol>`
 * is read as one block per item; text outside any element reads as a
 * paragraph. Blocks have no ids: Confluence stores a page as one document.
 *
 * @param source - The page body in storage format.
 * @returns The blocks.
 * @throws {StorageParseError} When the body is not well-formed.
 */
export const readBlocks = (source: string): DocumentBlock[] => {
  const blocks: DocumentBlock[] = []
  for (const node of parseStorage(source)) {
    if (isBlank(node)) continue
    if (node.kind !== 'element') {
      // Text outside any element: Confluence shows it as a paragraph.
      const storage = `<p>${source.slice(node.start, node.end).trim()}</p>`
      blocks.push(...readBlocks(storage))
      continue
    }
    const list = node.name === 'ul' || node.name === 'ol'
    if (list && node.children.every((child) => isBlank(child) || isElement(child, 'li'))) {
      const type = node.name === 'ul' ? 'bulleted_list_item' : 'numbered_list_item'
      for (const item of node.children) {
        if (isElement(item, 'li')) blocks.push(readBlock(source, item, type))
      }
      continue
    }
    const type = blockTypeOf(node)
    blocks.push(readBlock(source, node, type === 'li' ? 'bulleted_list_item' : type))
  }
  return blocks
}

/**
 * Checks a block's `raw` and parses its one element.
 * @param raw - The `raw` field as given.
 * @param label - The block's label, for errors.
 * @returns The element and the source it was parsed from.
 * @throws {TypeError} When `raw` is not `{ storage }` holding exactly one well-formed element.
 */
const rawElement = (raw: unknown, label: string): { element: StorageElement; source: string } => {
  if (!isRecord(raw) || typeof raw.storage !== 'string') {
    throw new TypeError(
      `${label}.raw must be { storage: '<p>…</p>' }: one storage-format element, as getBlocks() returns it.`,
    )
  }
  let nodes: StorageNode[]
  try {
    nodes = parseStorage(raw.storage)
  } catch (error) {
    if (error instanceof StorageParseError) {
      throw new TypeError(
        `${label}.raw.storage is not well-formed storage format: ${error.message}.`,
        { cause: error },
      )
    }
    throw error
  }
  const significant = nodes.filter((node) => !isBlank(node))
  const [element] = significant
  if (significant.length !== 1 || !isElement(element)) {
    throw new TypeError(
      `${label}.raw.storage must hold exactly one element, such as <p>…</p> or <table>…</table>.`,
    )
  }
  return { element, source: raw.storage }
}

/**
 * Checks and normalizes a code language: trimmed and lower-cased.
 * @param language - The language as given.
 * @param label - The block's label, for the error.
 * @returns The language (`''` for none).
 * @throws {TypeError} When it holds a line break or another control character.
 */
const checkedLanguage = (language: string, label: string): string => {
  if (/\p{Cc}/u.test(language)) {
    throw new TypeError(`${label}.language must be one line, such as 'typescript'.`)
  }
  return language.trim().toLowerCase()
}

/**
 * The storage format of a text block, built from its text. With `kept` (a
 * raw element of the same type), its start tag — attributes such as
 * alignment — and its macro parameters are kept, and only the text changes.
 *
 * @param type - A text block type.
 * @param text - The plain text.
 * @param language - The code language (code only).
 * @param kept - The raw element of the same type, and its source.
 * @returns One storage-format element.
 */
const buildTextBlock = (
  type: string,
  text: string,
  language: string | undefined,
  kept: { element: StorageElement; source: string } | undefined,
): string => {
  const content = escapeStorageText(text)
  const element = kept?.element
  /**
   * The start and end tags: the kept element's, or new ones.
   * @param name - The tag of a new element.
   * @returns The start and end tags.
   */
  const tags = (name: string): [string, string] =>
    element ? [startTag(element), `</${element.name}>`] : [`<${name}>`, `</${name}>`]
  /**
   * The kept element's macro parameters, except the ones that are rebuilt.
   * @param rebuilt - The parameter names written anew.
   * @returns The parameters' storage format, verbatim.
   */
  const parameters = (rebuilt: readonly string[]): string =>
    (element?.children ?? [])
      .filter(
        (child): child is StorageElement =>
          isElement(child, 'ac:parameter') && !rebuilt.includes(child.attributes['ac:name'] ?? ''),
      )
      .map((child) => kept?.source.slice(child.start, child.end) ?? '')
      .join('')

  const heading = HEADING_TYPE.exec(type)
  if (heading) {
    const [open, close] = tags(`h${heading[1]}`)
    return `${open}${content}${close}`
  }
  switch (type) {
    case 'bulleted_list_item':
    case 'numbered_list_item': {
      const [open, close] = tags('li')
      return `${open}${content}${close}`
    }
    case 'quote': {
      const [open, close] = tags('blockquote')
      return `${open}<p>${content}</p>${close}`
    }
    case 'code': {
      const open = element ? startTag(element) : '<ac:structured-macro ac:name="code">'
      const languageParameter = language
        ? `<ac:parameter ac:name="language">${escapeStorageText(language)}</ac:parameter>`
        : ''
      return (
        `${open}${parameters(['language'])}${languageParameter}` +
        `<ac:plain-text-body>${cdata(text)}</ac:plain-text-body>` +
        `</${element?.name ?? 'ac:structured-macro'}>`
      )
    }
    case 'callout': {
      const open = element ? startTag(element) : '<ac:structured-macro ac:name="info">'
      return (
        `${open}${parameters([])}<ac:rich-text-body><p>${content}</p></ac:rich-text-body>` +
        `</${element?.name ?? 'ac:structured-macro'}>`
      )
    }
    default: {
      const [open, close] = tags('p')
      return `${open}${content}${close}`
    }
  }
}

/**
 * Builds the storage format to write for a `DocumentBlock`.
 *
 * - The text types (see {@link CONFLUENCE_TEXT_BLOCK_TYPES}) are built from
 *   `text`, escaped so it always shows as text; `code` also takes `language`.
 * - With `raw` of the same type, its element is written unchanged unless
 *   `text` (or `language`) differs from what it shows; then its attributes
 *   and macro parameters are kept and the text is replaced.
 * - With `raw` of another type and no `text`, the new block takes the text
 *   `raw` shows (a heading turned into a paragraph keeps its words).
 * - Any other type is written from `raw` alone, verbatim.
 *
 * @param block - The block as given.
 * @param index - Its position, for errors.
 * @returns The block's storage format, and the list it goes in.
 * @throws {TypeError} When the block cannot be written; the message names the fix.
 */
export const toStoragePiece = (block: DocumentBlock, index: number): StoragePiece => {
  const label = `blocks[${index}]`
  if (!isRecord(block)) {
    throw new TypeError(`${label} must be a block such as { type: 'paragraph', text: '…' }.`)
  }
  const { type, text, language, raw } = block
  if (typeof type !== 'string' || type === '') {
    throw new TypeError(`${label}.type must be a block type such as 'paragraph' or 'heading_2'.`)
  }
  if (text !== undefined && typeof text !== 'string') {
    throw new TypeError(`${label}.text must be a string.`)
  }
  if (language !== undefined && typeof language !== 'string') {
    throw new TypeError(`${label}.language must be a string such as 'typescript'.`)
  }
  if (language !== undefined && type !== 'code') {
    throw new TypeError(`${label}.language applies only to code blocks.`)
  }

  const kept = raw === undefined ? undefined : rawElement(raw, label)
  const element = kept?.element
  const verbatim = element ? (kept?.source ?? '').slice(element.start, element.end) : ''
  const list =
    type === 'bulleted_list_item' ? 'ul' : type === 'numbered_list_item' ? 'ol' : undefined
  const rawType = element ? blockTypeOf(element) : undefined
  const sameType = element !== undefined && rawType === (list ? 'li' : type)

  if (type === 'divider') {
    if (text) {
      throw new TypeError(
        `${label}: a divider has no text. Put the text in its own paragraph or heading block.`,
      )
    }
    return { storage: sameType ? verbatim : '<hr />' }
  }

  if (CONFLUENCE_TEXT_BLOCK_TYPES.includes(type)) {
    const rawText = element ? (elementText(element) ?? '') : undefined
    const rawLanguage =
      sameType && element && type === 'code' ? macroParameter(element, 'language') : undefined
    const nextLanguage = language !== undefined ? checkedLanguage(language, label) : undefined
    const textChanged = text !== undefined && text !== rawText
    const languageChanged =
      nextLanguage !== undefined && nextLanguage !== (rawLanguage ?? '').toLowerCase()
    // An unchanged language (in any case) is kept as the raw block wrote it.
    const finalLanguage = languageChanged ? nextLanguage : (rawLanguage ?? nextLanguage)
    const storage =
      sameType && !textChanged && !languageChanged
        ? verbatim
        : buildTextBlock(type, text ?? rawText ?? '', finalLanguage, sameType ? kept : undefined)
    return { ...(list ? { list } : {}), storage }
  }

  if (!element) {
    throw new TypeError(
      `${label}: type '${type}' is not built from text (those are ` +
        `${CONFLUENCE_TEXT_BLOCK_TYPES.join(', ')} and divider). Pass its storage-format XHTML ` +
        `as raw — { storage: '<table>…</table>' }, for example a block read with getBlocks() — ` +
        'or use one of those types.',
    )
  }
  if (element.name === 'li') {
    throw new TypeError(
      `${label}: an <li> is written as a bulleted_list_item or numbered_list_item block.`,
    )
  }
  if (!sameType) {
    throw new TypeError(
      `${label}: raw.storage holds a '${rawType}' block, not a '${type}'. Set type to ` +
        `'${rawType}', or pass the raw that matches.`,
    )
  }
  if (text !== undefined && text !== (elementText(element) ?? '')) {
    throw new TypeError(
      `${label}: the text of a '${type}' block cannot be set; change its raw.storage instead.`,
    )
  }
  return { storage: verbatim }
}

/**
 * Joins pieces into storage format, putting consecutive list items of the
 * same kind into one `<ul>` / `<ol>`.
 * @param pieces - The pieces, in order.
 * @returns The storage format.
 */
export const assembleStorage = (pieces: readonly StoragePiece[]): string => {
  let out = ''
  let open: 'ul' | 'ol' | undefined
  for (const piece of pieces) {
    if (piece.list !== open) {
      if (open) out += `</${open}>`
      if (piece.list) out += `<${piece.list}>`
      open = piece.list
    }
    out += piece.storage
  }
  if (open) out += `</${open}>`
  return out
}

/**
 * The last element of a page body, when the body ends with one.
 * @param source - The page body.
 * @returns The element, or `undefined` (also for a body that does not parse).
 */
const lastElement = (source: string): StorageElement | undefined => {
  let nodes: StorageNode[]
  try {
    nodes = parseStorage(source)
  } catch (_error) {
    // Intentional: a body this parser cannot read is appended to, never merged into.
    return undefined
  }
  const last = nodes.filter((node) => !isBlank(node)).at(-1)
  return isElement(last) ? last : undefined
}

/**
 * Appends pieces to a page body. List items that continue a list the body
 * ends with go inside it, so a numbered list keeps counting instead of
 * starting again at 1.
 *
 * @param existing - The page body.
 * @param pieces - The pieces to append, in order.
 * @returns The new page body.
 */
export const appendStorage = (existing: string, pieces: readonly StoragePiece[]): string => {
  const kind = pieces[0]?.list
  const last = kind ? lastElement(existing) : undefined
  if (!kind || !last || last.name !== kind || last.contentEnd === last.end) {
    return existing + assembleStorage(pieces)
  }
  let count = 0
  while (pieces[count]?.list === kind) count += 1
  const items = pieces
    .slice(0, count)
    .map((piece) => piece.storage)
    .join('')
  return (
    existing.slice(0, last.contentEnd) +
    items +
    existing.slice(last.contentEnd) +
    assembleStorage(pieces.slice(count))
  )
}
