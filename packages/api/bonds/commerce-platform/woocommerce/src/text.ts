/**
 * Plain text from WordPress: product names and term names arrive
 * HTML-escaped (`Shirts &amp; Tops`) and descriptions arrive as HTML.
 *
 * @module
 */

/** The named entities WordPress writes into titles and descriptions. */
const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: String.fromCodePoint(0x2013),
  mdash: String.fromCodePoint(0x2014),
  lsquo: String.fromCodePoint(0x2018),
  rsquo: String.fromCodePoint(0x2019),
  ldquo: String.fromCodePoint(0x201c),
  rdquo: String.fromCodePoint(0x201d),
  hellip: String.fromCodePoint(0x2026),
  trade: String.fromCodePoint(0x2122),
  reg: String.fromCodePoint(0x00ae),
  copy: String.fromCodePoint(0x00a9),
  euro: String.fromCodePoint(0x20ac),
  pound: String.fromCodePoint(0x00a3),
  yen: String.fromCodePoint(0x00a5),
  deg: String.fromCodePoint(0x00b0),
  times: String.fromCodePoint(0x00d7),
}

/** An entity reference: named, decimal or hexadecimal. */
const ENTITY = /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z]{2,8}));/g

/** Elements whose content is never text. */
const NON_TEXT_ELEMENTS = /<(script|style|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi

/** Tags that end a line of text. */
const LINE_BREAKS =
  /<br\s*\/?>|<\/(?:p|div|li|h[1-6]|tr|blockquote|pre|ul|ol|table|section|article)\s*>/gi

/**
 * Decodes HTML entity references. Unknown named entities are kept as written;
 * a numeric reference to an invalid code point becomes U+FFFD.
 * @param value - Text that may contain entity references.
 * @returns The decoded text.
 */
export const decodeEntities = (value: string): string =>
  value.replace(ENTITY, (match, decimal?: string, hex?: string, name?: string) => {
    if (name !== undefined) return NAMED_ENTITIES[name] ?? match
    const codePoint = decimal !== undefined ? Number(decimal) : Number.parseInt(hex ?? '', 16)
    const valid =
      codePoint > 0 && codePoint <= 0x10ffff && (codePoint < 0xd800 || codePoint > 0xdfff)
    return String.fromCodePoint(valid ? codePoint : 0xfffd)
  })

/**
 * Converts WordPress HTML to plain text: drops scripts, styles, comments and
 * tags, turns line-ending tags into line breaks, decodes entities, and
 * collapses runs of spaces and blank lines.
 * @param html - The HTML.
 * @returns The plain text, trimmed (empty when nothing but markup was there).
 */
export const htmlToText = (html: string): string =>
  decodeEntities(
    html
      .replace(/\r\n?/g, '\n')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(NON_TEXT_ELEMENTS, '')
      .replace(LINE_BREAKS, '\n')
      .replace(/<[^>]*>/g, ''),
  )
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
