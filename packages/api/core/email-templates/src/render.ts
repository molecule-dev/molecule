/**
 * Template rendering.
 *
 * Resolves the locale-appropriate `subject`, `text`, and (optional) `html`
 * for a given template by delegating to the bonded i18n provider via `t()`.
 * Every template uses `{{variable}}` syntax in both English fallbacks and
 * translation files.
 *
 * The variables themselves are filled in here, not by the i18n library: a
 * value can be anything a person typed, and an email body is HTML. Each value
 * is written the way its place allows. In text (and in the subject and the
 * plain-text body) it is shown as typed. In the html body it is escaped, so it
 * stays text; in a link it must also be a web address (`http`, `https`,
 * `mailto`, `tel`, or a relative path), or the link goes nowhere.
 *
 * @module
 */

import { t } from '@molecule/api-i18n'

import type { EmailTemplate, EmailTemplateVariables, RenderedEmail } from './types.js'

/**
 * Render a template into a `RenderedEmail` ready to send.
 *
 * @param template - The template to render.
 * @param variables - Optional values used for `{{variable}}` interpolation. A
 *   value is reader-controlled unless the app says otherwise, so it never
 *   becomes markup: see the module notes.
 * @param locale - Optional locale override (e.g. `'fr'`); defaults to the
 *   bonded i18n provider's current locale.
 * @returns The rendered subject, text, and (optional) html.
 */
export const renderTemplate = (
  template: EmailTemplate,
  variables: EmailTemplateVariables = {},
  locale?: string,
): RenderedEmail => {
  const values = Object.values(variables)
  // Each variable stands in the template as a plain marker, so the i18n
  // provider only places it; this module writes the real value.
  const markers: Record<string, string> = {}
  Object.keys(variables).forEach((key, index) => {
    markers[key] = marker(index)
  })

  const subject = fill(
    t(template.subjectKey, markers, { defaultValue: template.defaultSubject, locale }),
    values,
    'plain',
  )

  const text = fill(
    t(template.textKey, markers, { defaultValue: template.defaultText, locale }),
    values,
    'plain',
  )

  let html: string | undefined
  if (template.htmlKey) {
    html = fill(
      t(template.htmlKey, markers, {
        defaultValue: template.defaultHtml ?? template.defaultText,
        locale,
      }),
      values,
      'html',
    )
  }

  return { subject, text, ...(html != null ? { html } : {}) }
}

const MARKER_START = 'xMoleculeValue'
const MARKER_END = 'Endx'
const MARKER = /xMoleculeValue(\d+)Endx/g
const LEFTOVER = /\{\{\s*\w+\s*\}\}/g

const marker = (index: number): string => `${MARKER_START}${index}${MARKER_END}`

/**
 * Replace every marker with its value, written for the body it sits in. A
 * value is written once and never read again, so one that looks like a marker
 * or a `{{variable}}` stays as typed. A `{{variable}}` no value was given for
 * is removed first.
 *
 * @param template - The translated template, with markers where values go.
 * @param values - The values, in the order the markers were numbered.
 * @param writing - `plain` for the subject and the text body, `html` for the
 *   html body.
 * @returns The body with every value written in.
 */
const fill = (template: string, values: unknown[], writing: 'plain' | 'html'): string => {
  const placed = template.replace(LEFTOVER, '')
  let out = ''
  let end = 0
  for (const match of placed.matchAll(MARKER)) {
    const at = match.index
    out += placed.slice(end, at)
    const value = shown(values[Number(match[1])])
    out += writing === 'html' ? writtenInHtml(value, placed.slice(0, at)) : value
    end = at + match[0].length
  }
  return out + placed.slice(end)
}

/** A value as a person reads it: numbers and words as typed, a date as a date. */
const shown = (value: unknown): string => {
  if (value == null) return ''
  if (value instanceof Date) return value.toLocaleDateString()
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  // Anything else is shown as its JSON, so the message says something.
  try {
    return JSON.stringify(value) ?? String(value)
  } catch (_error) {
    // Circular references and BigInt cannot be stringified.
    return String(value)
  }
}

const ENTITIES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}
const escape = (value: string): string => value.replace(/[&<>"']/g, (char) => ENTITIES[char]!)

/** Elements whose content a browser reads as code or as raw text, never as HTML. */
const CODE_ELEMENTS = new Set([
  'script',
  'style',
  'xmp',
  'iframe',
  'noembed',
  'noframes',
  'plaintext',
])

/** Attributes whose value a browser follows as an address. */
const ADDRESS_ATTRIBUTES = new Set([
  'href',
  'src',
  'action',
  'formaction',
  'poster',
  'background',
  'cite',
  'longdesc',
  'usemap',
  'data',
  'srcset',
  'ping',
  'xlink:href',
])

/** The schemes a value may link to. Anything else, `javascript:` first of all, goes nowhere. */
const LINK_SCHEMES = new Set(['http', 'https', 'mailto', 'tel'])

const TAG = /<\s*(\/?)\s*([a-z][a-z0-9:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi
const OPEN_QUOTED_VALUE = /([^\s"'>/=]+)\s*=\s*(["'])(?:(?!\2)[\s\S])*$/
const OPEN_BARE_VALUE = /([^\s"'>/=]+)\s*=\s*([^\s>]*)$/

/**
 * Write a value into the html body at the place `before` ends.
 *
 * The template is the app's own; the value is not. So the value may fill text
 * or an attribute's value, and nothing else: it is escaped there, it is
 * dropped where it would become code, a tag or an attribute name, and an
 * address it supplies must be a web address.
 *
 * @param value - The value to write.
 * @param before - The html body up to the place being written.
 * @returns The value as it may appear there.
 */
const writtenInHtml = (value: string, before: string): string => {
  const open = before.lastIndexOf('<')
  if (open === -1 || closesAt(before, open) !== -1) {
    // Text between tags. Inside a code element no escaping makes it safe.
    const tag = lastTag(before)
    if (tag && tag.closing === '' && CODE_ELEMENTS.has(tag.name.toLowerCase())) return ''
    return escape(value)
  }

  const attribute = openAttribute(before.slice(open))
  if (!attribute) return ''
  const written =
    attribute.atStart &&
    ADDRESS_ATTRIBUTES.has(attribute.name.toLowerCase()) &&
    !isWebAddress(value)
      ? '#'
      : value
  return attribute.quoted
    ? escape(written)
    : // Unquoted, a space, an equals sign or a backtick would end the value.
      escape(written).replace(/[\s`=]/g, (char) => `&#${char.codePointAt(0)};`)
}

/**
 * Where the tag opened at `open` closes, reading quoted attribute values as
 * text so a `>` inside one does not end the tag.
 *
 * @param html - The html body.
 * @param open - The index of the tag's `<`.
 * @returns The index of the tag's `>`, or -1 while the tag is still open.
 */
const closesAt = (html: string, open: number): number => {
  let quote: string | null = null
  for (let at = open + 1; at < html.length; at++) {
    const char = html[at]
    if (quote) {
      if (char === quote) quote = null
    } else if (char === '"' || char === "'") {
      quote = char
    } else if (char === '>') {
      return at
    }
  }
  return -1
}

/** The last tag in `html`, if any, and whether it closes its element. */
const lastTag = (html: string): { name: string; closing: string } | null => {
  let last: RegExpExecArray | null = null
  for (const match of html.matchAll(TAG)) last = match
  return last ? { closing: last[1]!, name: last[2]! } : null
}

/**
 * The attribute value that `tag` (a tag opened but not closed) leaves open at
 * its end, where a value is about to be written.
 *
 * @param tag - The tag from its `<` up to the place being written.
 * @returns The attribute's name, whether its value is quoted, and whether the
 *   value starts there, or null when the place is not inside an attribute's
 *   value.
 */ const openAttribute = (
  tag: string,
): { name: string; quoted: boolean; atStart: boolean } | null => {
  const quoted = OPEN_QUOTED_VALUE.exec(tag)
  if (quoted) {
    const opensAt = quoted.index + quoted[0].lastIndexOf(quoted[2]!)
    return { name: quoted[1]!, quoted: true, atStart: opensAt === tag.length - 1 }
  }
  const bare = OPEN_BARE_VALUE.exec(tag)
  return bare ? { name: bare[1]!, quoted: false, atStart: bare[2] === '' } : null
}

/**
 * Whether an address a value supplies is one an email may link to: no scheme
 * at all (a relative path), or one of the web's. A browser ignores whitespace
 * and control characters while reading the scheme, so they are ignored here.
 *
 * @param value - The address as supplied.
 * @returns `true` when it may be linked.
 */
const isWebAddress = (value: string): boolean => {
  const compact = [...value].filter((char) => char > ' ').join('')
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(compact)
  return scheme === null || LINK_SCHEMES.has(scheme[1]!.toLowerCase())
}
