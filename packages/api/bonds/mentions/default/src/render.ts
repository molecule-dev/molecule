/**
 * `render()` and the escaping it relies on.
 *
 * Security rules, enforced here rather than left to callers:
 * - `html` escapes the WHOLE text and every value it writes (`&`, `<`, `>`,
 *   `"`, `'`), in element content and attributes alike.
 * - A link is written only for a URL that {@link isSafeMentionUrl} accepts;
 *   any other mention renders unlinked.
 *
 * @module
 */

import type { MentionMatch, MentionRenderOptions } from '@molecule/api-mentions'

import { assertText, resolveRenderOptions } from './options.js'
import { scanMentions } from './parse.js'

/**
 * Escapes the five HTML-significant characters, for element content and
 * quoted attribute values alike.
 *
 * @param value - Text to escape.
 * @returns The escaped text.
 */
export const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;'
      case '<':
        return '&lt;'
      case '>':
        return '&gt;'
      case '"':
        return '&quot;'
      default:
        return '&#39;'
    }
  })

/**
 * Backslash-escapes the Markdown punctuation that could start emphasis, code,
 * a link, raw HTML or a character reference inside link text.
 *
 * @param value - Text to escape.
 * @returns The escaped text, safe as Markdown link text.
 */
export const escapeMarkdown = (value: string): string =>
  value.replace(/[\\`*_{}[\]()#+!|<>~&]/g, '\\$&')

/**
 * Encodes a URL for a Markdown link destination: `(`, `)`, `<`, `>` and `\`
 * are percent-encoded, and `&` is backslash-escaped so no character reference
 * (`&colon;`) is decoded.
 *
 * @param url - A URL that passed {@link isSafeMentionUrl}.
 * @returns The destination text.
 */
const toMarkdownDestination = (url: string): string =>
  url.replace(/[()<>\\&]/g, (char) =>
    char === '&' ? '\\&' : `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  )

/** A character reference that HTML or Markdown would decode: `&#58;`, `&colon;`. */
const CHARACTER_REFERENCE = /&(?:#|[A-Za-z][A-Za-z0-9]{0,31};)/

/** Characters that end a URL's scheme position: a `:` after one is not a scheme. */
const SCHEME_END = /[/?#\\]/

/**
 * Whether a URL may be used as a mention link: an `http:`/`https:` URL or a
 * relative one (`/users/42`, `profile?id=42`, `//host/path`), with no
 * whitespace, no control characters and no character references.
 *
 * Whitespace and control characters are refused because browsers drop them
 * from a URL before reading its scheme (`java\tscript:` runs as
 * `javascript:`); character references because Markdown and HTML decode them
 * (`javascript&colon;`).
 *
 * @param url - The candidate URL.
 * @returns `true` when the URL is safe to link to.
 */
export const isSafeMentionUrl = (url: unknown): url is string => {
  if (typeof url !== 'string' || url === '') return false
  for (let i = 0; i < url.length; i++) {
    const code = url.charCodeAt(i)
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f)) return false
  }
  if (CHARACTER_REFERENCE.test(url)) return false
  const colon = url.indexOf(':')
  if (colon === -1) return true
  const schemeEnd = url.search(SCHEME_END)
  if (schemeEnd !== -1 && schemeEnd < colon) return true
  const scheme = url.slice(0, colon).toLowerCase()
  return scheme === 'http' || scheme === 'https'
}

/**
 * The text a mention is shown as: `@handle` as written, or `@Display Name`.
 *
 * @param match - The mention.
 * @returns The label.
 */
const labelOf = (match: MentionMatch): string => {
  if (match.displayName === undefined) return match.raw
  return match.displayName.startsWith('@') ? match.displayName : `@${match.displayName}`
}

/**
 * The URL to link a mention to, or `undefined` when there is no template or
 * its result is not safe.
 *
 * @param match - The mention.
 * @param urlTemplate - The caller's URL builder.
 * @returns A safe URL, or `undefined`.
 */
const urlOf = (
  match: MentionMatch,
  urlTemplate: ((match: MentionMatch) => string) | undefined,
): string | undefined => {
  if (!urlTemplate) return undefined
  const url: unknown = urlTemplate({ ...match })
  return isSafeMentionUrl(url) ? url : undefined
}

const renderHtmlMention = (match: MentionMatch, url: string | undefined): string => {
  const data =
    match.id === undefined
      ? ` data-mention-handle="${escapeHtml(match.handle)}"`
      : ` data-mention-id="${escapeHtml(match.id)}"`
  const label = escapeHtml(labelOf(match))
  return url === undefined
    ? `<span class="mention"${data}>${label}</span>`
    : `<a class="mention" href="${escapeHtml(url)}"${data}>${label}</a>`
}

const renderMarkdownMention = (match: MentionMatch, url: string | undefined): string => {
  if (url !== undefined) return `[${escapeMarkdown(labelOf(match))}](${toMarkdownDestination(url)})`
  // Unlinked: a plain mention stays exactly as written; a structured one
  // becomes its readable label.
  return match.displayName === undefined ? match.raw : escapeMarkdown(labelOf(match))
}

/**
 * Renders the mentions in a text.
 *
 * - `html` (default): the whole text is HTML-escaped; a mention becomes
 *   `<a class="mention" href="…" data-mention-handle="…">@label</a>`
 *   (`data-mention-id` for a structured mention), or a
 *   `<span class="mention" …>` when it has no safe URL.
 * - `markdown`: a mention becomes `[@label](url)`; without a safe URL a plain
 *   mention is left as written and a structured one becomes `@label`. The
 *   rest of the text is unchanged.
 * - `plain`: a structured mention becomes `@Display Name`; the rest is unchanged.
 *
 * @param text - The text to render.
 * @param options - Format, URL template and parse options.
 * @returns The rendered text.
 * @throws {TypeError} If `text` is not a string, `format` is unknown,
 *   `urlTemplate` is not a function, or an option has the wrong type.
 * @throws {RangeError} If `maxMentions` is not a whole number ≥ 0.
 */
export const render = (text: string, options?: MentionRenderOptions): string => {
  assertText(text, 'render')
  const { format, urlTemplate, maxMentions, ignoreCodeBlocks } = resolveRenderOptions(options)
  const outside = format === 'html' ? escapeHtml : (value: string): string => value

  let output = ''
  let last = 0
  let rendered = 0
  if (maxMentions > 0) {
    for (const match of scanMentions(text, ignoreCodeBlocks)) {
      output += outside(text.slice(last, match.start))
      if (format === 'plain') output += labelOf(match)
      else if (format === 'html') output += renderHtmlMention(match, urlOf(match, urlTemplate))
      else output += renderMarkdownMention(match, urlOf(match, urlTemplate))
      last = match.end
      rendered++
      if (rendered >= maxMentions) break
    }
  }
  return output + outside(text.slice(last))
}
