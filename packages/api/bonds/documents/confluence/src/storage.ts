/**
 * Confluence storage format: a small, strict parser for the XHTML a page body
 * is stored in, the escapers that make untrusted text safe to write into it,
 * and plain-text extraction.
 *
 * @see https://confluence.atlassian.com/doc/confluence-storage-format-790796544.html
 *
 * @module
 */

/** An element, with its position in the parsed source. */
export interface StorageElement {
  /** The node kind. */
  kind: 'element'
  /** The tag name as written, prefix included (`p`, `ac:structured-macro`, `ri:page`). */
  name: string
  /** The attributes, values decoded (`&amp;` read as `&`). */
  attributes: Record<string, string>
  /** The child nodes, in order. */
  children: StorageNode[]
  /** Where the start tag begins in the source. */
  start: number
  /** Where the element ends in the source (after its end tag). */
  end: number
  /** Where its content begins (after the start tag). */
  contentStart: number
  /** Where its content ends (before the end tag). */
  contentEnd: number
}

/** A run of text, entities decoded. */
export interface StorageText {
  /** The node kind. */
  kind: 'text'
  /** The decoded text. */
  value: string
  /** Where it begins in the source. */
  start: number
  /** Where it ends in the source. */
  end: number
}

/** A CDATA section (the content of a code macro's `ac:plain-text-body`). */
export interface StorageCData {
  /** The node kind. */
  kind: 'cdata'
  /** The section's content, verbatim. */
  value: string
  /** Where it begins in the source. */
  start: number
  /** Where it ends in the source. */
  end: number
}

/** A comment. */
export interface StorageComment {
  /** The node kind. */
  kind: 'comment'
  /** Where it begins in the source. */
  start: number
  /** Where it ends in the source. */
  end: number
}

/** One node of parsed storage format. */
export type StorageNode = StorageElement | StorageText | StorageCData | StorageComment

/** Storage format that is not well-formed XHTML. */
export class StorageParseError extends Error {
  /** Where in the source the problem is, as a character offset. */
  readonly offset: number

  /**
   * Builds the error.
   * @param problem - What is wrong.
   * @param offset - Where, as a character offset.
   */
  constructor(problem: string, offset: number) {
    super(`${problem} at character ${offset}`)
    this.name = 'StorageParseError'
    this.offset = offset
  }
}

/** The deepest element nesting the parser accepts. */
export const MAX_STORAGE_DEPTH = 256

/** HTML elements that never have content; tolerated without the XHTML `/>`. */
const VOID_ELEMENTS: ReadonlySet<string> = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
])

const TAG_NAME = /[A-Za-z_][\w.:-]*/y
const END_TAG = /<\/([A-Za-z_][\w.:-]*)[ \t\r\n]*>/y
const ATTRIBUTE = /([A-Za-z_][\w.:-]*)[ \t\r\n]*=[ \t\r\n]*(?:"([^"<]*)"|'([^'<]*)')/y
const SPACE = /[ \t\r\n]+/y

/** HTML named entities Confluence writes, by code point. */
const NAMED_ENTITIES: ReadonlyMap<string, number> = new Map<string, number>([
  ['amp', 38],
  ['lt', 60],
  ['gt', 62],
  ['quot', 34],
  ['apos', 39],
  ['nbsp', 160],
  // 161–191, in code point order.
  ...'iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest'
    .split(' ')
    .map((name, index): [string, number] => [name, 161 + index]),
  // 192–255, in code point order.
  ...'Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml'
    .split(' ')
    .map((name, index): [string, number] => [name, 192 + index]),
  ['OElig', 338],
  ['oelig', 339],
  ['Scaron', 352],
  ['scaron', 353],
  ['Yuml', 376],
  ['fnof', 402],
  ['circ', 710],
  ['tilde', 732],
  ['ensp', 8194],
  ['emsp', 8195],
  ['thinsp', 8201],
  ['zwnj', 8204],
  ['zwj', 8205],
  ['lrm', 8206],
  ['rlm', 8207],
  ['ndash', 8211],
  ['mdash', 8212],
  ['lsquo', 8216],
  ['rsquo', 8217],
  ['sbquo', 8218],
  ['ldquo', 8220],
  ['rdquo', 8221],
  ['bdquo', 8222],
  ['dagger', 8224],
  ['Dagger', 8225],
  ['bull', 8226],
  ['hellip', 8230],
  ['permil', 8240],
  ['prime', 8242],
  ['Prime', 8243],
  ['lsaquo', 8249],
  ['rsaquo', 8250],
  ['euro', 8364],
  ['trade', 8482],
  ['larr', 8592],
  ['uarr', 8593],
  ['rarr', 8594],
  ['darr', 8595],
  ['harr', 8596],
  ['lArr', 8656],
  ['rArr', 8658],
  ['hArr', 8660],
  ['minus', 8722],
  ['infin', 8734],
  ['asymp', 8776],
  ['ne', 8800],
  ['le', 8804],
  ['ge', 8805],
])

/** A character reference: decimal, hexadecimal or named. */
const CHARACTER_REFERENCE = /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,31}));/g

/** The character that stands in for one storage format cannot hold. */
export const REPLACEMENT_CHARACTER = '\uFFFD'

/**
 * Characters XML 1.0 cannot hold at all, not even as character references:
 * control characters other than tab, line feed and carriage return, unpaired
 * surrogates, and U+FFFE / U+FFFF.
 */
const UNREPRESENTABLE = /[^\P{Cc}\t\n\r]|\p{Cs}|[\uFFFE\uFFFF]/gu

/**
 * Decodes character references (`&amp;`, `&#8217;`, `&#x2019;`, `&rsquo;`).
 * An unknown name, or a number that is not a character, is left as written.
 * @param text - Text as written in the source.
 * @returns The decoded text.
 */
export const decodeEntities = (text: string): string =>
  text.includes('&')
    ? text.replace(
        CHARACTER_REFERENCE,
        (reference: string, decimal?: string, hex?: string, name?: string): string => {
          const code =
            decimal !== undefined
              ? Number.parseInt(decimal, 10)
              : hex !== undefined
                ? Number.parseInt(hex, 16)
                : NAMED_ENTITIES.get(name ?? '')
          if (code === undefined) return reference
          const valid = code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
          return valid ? String.fromCodePoint(code) : REPLACEMENT_CHARACTER
        },
      )
    : text

/**
 * Replaces every character storage format cannot hold (see
 * {@link REPLACEMENT_CHARACTER}) and normalizes line breaks to `\n`.
 * @param text - Any text.
 * @returns Text XML can hold.
 */
export const xmlSafe = (text: string): string =>
  text.replace(/\r\n?/g, '\n').replace(UNREPRESENTABLE, REPLACEMENT_CHARACTER)

/**
 * Escapes untrusted text for element content. Every character that has a
 * meaning in XHTML (`&`, `<`, `>`, `"`, `'`) becomes a character reference,
 * so no text can open a tag, a macro, a CDATA section or an entity; line
 * breaks become `<br />`.
 *
 * @param text - Plain text.
 * @returns Storage-format content that shows exactly that text.
 */
export const escapeStorageText = (text: string): string =>
  xmlSafe(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/\n/g, '<br />')

/**
 * Escapes a value for a double-quoted attribute; tabs and line breaks become
 * references so the value is kept exactly.
 * @param value - The attribute value.
 * @returns The escaped value, without the quotes.
 */
export const escapeAttribute = (value: string): string =>
  xmlSafe(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/\t/g, '&#9;')
    .replace(/\n/g, '&#10;')

/**
 * Wraps text in CDATA (the body of a code macro). A `]]>` inside the text is
 * split across two sections, so the text cannot end the section early.
 * @param text - Plain text.
 * @returns One or more CDATA sections that read back as exactly that text.
 */
export const cdata = (text: string): string =>
  `<![CDATA[${xmlSafe(text).replace(/]]>/g, ']]]]><![CDATA[>')}]]>`

/**
 * Parses storage format into nodes. Strict about structure — every element
 * closed, in order, attributes quoted — because a page body is XHTML;
 * tolerant only of HTML void elements written without `/>` (`<br>`).
 *
 * @param source - Storage-format XHTML (a page body or one block).
 * @returns The top-level nodes, in order.
 * @throws {StorageParseError} When the source is not well-formed.
 */
export const parseStorage = (source: string): StorageNode[] => {
  const root: StorageNode[] = []
  const stack: StorageElement[] = []
  const siblings = (): StorageNode[] => stack[stack.length - 1]?.children ?? root
  let i = 0
  while (i < source.length) {
    if (source[i] !== '<') {
      const next = source.indexOf('<', i)
      const end = next === -1 ? source.length : next
      siblings().push({ kind: 'text', value: decodeEntities(source.slice(i, end)), start: i, end })
      i = end
      continue
    }
    if (source.startsWith('<!--', i)) {
      const close = source.indexOf('-->', i + 4)
      if (close === -1) throw new StorageParseError('An unclosed comment', i)
      siblings().push({ kind: 'comment', start: i, end: close + 3 })
      i = close + 3
      continue
    }
    if (source.startsWith('<![CDATA[', i)) {
      const close = source.indexOf(']]>', i + 9)
      if (close === -1) throw new StorageParseError('An unclosed CDATA section', i)
      siblings().push({
        kind: 'cdata',
        value: source.slice(i + 9, close),
        start: i,
        end: close + 3,
      })
      i = close + 3
      continue
    }
    if (source.startsWith('</', i)) {
      END_TAG.lastIndex = i
      const match = END_TAG.exec(source)
      if (!match) throw new StorageParseError('A malformed end tag', i)
      const name = match[1] ?? ''
      const open = stack[stack.length - 1]
      i = END_TAG.lastIndex
      if (open?.name === name) {
        stack.pop()
        open.contentEnd = match.index
        open.end = i
      } else if (!VOID_ELEMENTS.has(name.toLowerCase())) {
        throw new StorageParseError(
          open ? `</${name}> where </${open.name}> was expected` : `</${name}> closes nothing`,
          match.index,
        )
      }
      continue
    }
    TAG_NAME.lastIndex = i + 1
    const nameMatch = TAG_NAME.exec(source)
    if (!nameMatch) throw new StorageParseError('A "<" that starts no tag (write it as &lt;)', i)
    const name = nameMatch[0]
    const attributes: Record<string, string> = {}
    let j = TAG_NAME.lastIndex
    let selfClosing = false
    for (;;) {
      SPACE.lastIndex = j
      const spaced = SPACE.exec(source) !== null
      if (spaced) j = SPACE.lastIndex
      if (source.startsWith('/>', j)) {
        selfClosing = true
        j += 2
        break
      }
      if (source[j] === '>') {
        j += 1
        break
      }
      ATTRIBUTE.lastIndex = j
      const attribute = spaced ? ATTRIBUTE.exec(source) : null
      if (!attribute) {
        throw new StorageParseError(
          j >= source.length ? `An unclosed <${name}> tag` : `A malformed attribute in <${name}>`,
          j,
        )
      }
      attributes[attribute[1] ?? ''] = decodeEntities(attribute[2] ?? attribute[3] ?? '')
      j = ATTRIBUTE.lastIndex
    }
    const element: StorageElement = {
      kind: 'element',
      name,
      attributes,
      children: [],
      start: i,
      end: j,
      contentStart: j,
      contentEnd: j,
    }
    siblings().push(element)
    if (!selfClosing && !VOID_ELEMENTS.has(name.toLowerCase())) {
      if (stack.length >= MAX_STORAGE_DEPTH) {
        throw new StorageParseError(`Elements nested deeper than ${MAX_STORAGE_DEPTH}`, i)
      }
      stack.push(element)
    }
    i = j
  }
  const unclosed = stack[stack.length - 1]
  if (unclosed) throw new StorageParseError(`<${unclosed.name}> is never closed`, unclosed.start)
  return root
}

/**
 * Whether a node is an element, optionally of a given name.
 * @param node - The node.
 * @param name - The tag name to match.
 * @returns `true` for a (matching) element.
 */
export const isElement = (node: StorageNode | undefined, name?: string): node is StorageElement =>
  node?.kind === 'element' && (name === undefined || node.name === name)

/**
 * Whether a node shows nothing: a comment, or text that is only whitespace.
 * @param node - The node.
 * @returns `true` for a blank node.
 */
export const isBlank = (node: StorageNode): boolean =>
  node.kind === 'comment' || (node.kind === 'text' && node.value.trim() === '')

/**
 * Rebuilds an element's start tag from its parsed attributes, escaped again,
 * so it is well-formed whatever quoting the source used.
 * @param element - The element.
 * @returns The start tag, such as `<p style="text-align: center;">`.
 */
export const startTag = (element: StorageElement): string =>
  `<${element.name}${Object.entries(element.attributes)
    .map(([key, value]) => ` ${key}="${escapeAttribute(value)}"`)
    .join('')}>`

/** Elements whose text is a line (or lines) of its own. */
const BLOCK_ELEMENTS: ReadonlySet<string> = new Set([
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'div',
  'section',
  'li',
  'ul',
  'ol',
  'dl',
  'dt',
  'dd',
  'blockquote',
  'pre',
  'hr',
  'table',
  'caption',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'ac:structured-macro',
  'ac:macro',
  'ac:rich-text-body',
  'ac:plain-text-body',
  'ac:task-list',
  'ac:task',
  'ac:task-body',
  'ac:layout',
  'ac:layout-section',
  'ac:layout-cell',
  'ac:adf-extension',
  'ac:adf-node',
  'ac:adf-content',
])

/** Table cells: separated by tabs within a row. */
const CELL_ELEMENTS: ReadonlySet<string> = new Set(['td', 'th'])

/** Elements that hold settings, not text a reader sees. */
const HIDDEN_ELEMENTS: ReadonlySet<string> = new Set([
  'ac:parameter',
  'ac:placeholder',
  'ac:task-id',
  'ac:task-uuid',
  'ac:task-status',
  'ac:adf-attribute',
  'ac:adf-fallback',
])

/**
 * The separator a node's text owes its neighbours.
 * @param node - The node.
 * @returns `'\n'` for a block, `'\t'` for a table cell, `''` for inline content.
 */
const separatorOf = (node: StorageNode): string =>
  node.kind !== 'element'
    ? ''
    : BLOCK_ELEMENTS.has(node.name)
      ? '\n'
      : CELL_ELEMENTS.has(node.name)
        ? '\t'
        : ''

/**
 * The text a node shows, formatting dropped.
 * @param node - The node.
 * @returns Its plain text.
 */
export const textOf = (node: StorageNode): string => {
  if (node.kind === 'text' || node.kind === 'cdata') return node.value
  if (node.kind === 'comment') return ''
  const { name, attributes } = node
  if (name === 'br') return '\n'
  if (HIDDEN_ELEMENTS.has(name) || name.startsWith('ri:')) return ''
  if (name === 'ac:emoticon') return attributes['ac:emoji-fallback'] ?? ''
  const inner = joinText(node.children)
  if (inner !== '') return inner
  if (name === 'ac:link') {
    const target = node.children.find(
      (child): child is StorageElement => isElement(child) && child.name.startsWith('ri:'),
    )
    return target?.attributes['ri:content-title'] ?? target?.attributes['ri:filename'] ?? ''
  }
  if (name === 'time') return attributes.datetime ?? ''
  return ''
}

/**
 * Joins the text of sibling nodes: blocks on lines of their own, table cells
 * separated by tabs, inline content run together. Whitespace-only text
 * between blocks (source indentation) is dropped.
 *
 * @param nodes - Sibling nodes.
 * @returns Their plain text.
 */
export const joinText = (nodes: readonly StorageNode[]): string => {
  const hasBlocks = nodes.some((node) => separatorOf(node) !== '')
  let out = ''
  let owed = ''
  for (const node of nodes) {
    if (hasBlocks && isBlank(node)) continue
    const text = textOf(node)
    if (text === '') continue
    const separator = separatorOf(node)
    if (out !== '' && (separator || owed)) out += separator || owed
    out += text
    owed = separator
  }
  return out
}
