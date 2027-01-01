/**
 * WHATWG HTML5 character reference decoding and state-machine HTML tag/reference collection.
 *
 * @module
 */

import { inflateRawSync } from 'node:zlib'

import type {
  DecodeHtmlEntitiesOptions,
  HtmlDeploymentUrl,
  HtmlReference,
  ParsedHtmlInfo,
} from './types.js'

const LINK_ASSET_RELS = new Set(['stylesheet', 'icon', 'preload', 'modulepreload', 'manifest'])
const META_DEPLOYMENT_URL_KEYS = new Set([
  'og:url',
  'og:image',
  'og:image:url',
  'og:image:secure_url',
  'og:audio',
  'og:audio:url',
  'og:audio:secure_url',
  'og:video',
  'og:video:url',
  'og:video:secure_url',
  'twitter:url',
  'twitter:image',
  'twitter:image:src',
  'twitter:player',
])
const NETWORK_OR_PROTOCOL_REL_URL_RE = /^(?:(?:https?|wss?):\/\/|\/\/)[^/\\]/i
const IPV4_LOOPBACK_RE = /^127(?:\.\d{1,3}){3}$/

/**
 * Determine whether a URL attribute targets a local/loopback host (`localhost`,
 * `*.localhost`, `127.0.0.0/8`, `[::1]`, `0.0.0.0`, or `[::]`) over HTTP(S),
 * WebSocket, or a protocol-relative network reference.
 *
 * Relative paths (for example `/blog/localhost-guide/`), `#fragments`, and
 * non-network schemes (`mailto:`, `data:`) return `false`.
 *
 * @param rawUrl - Trimmed HTML attribute URL value.
 * @returns `true` when the URL targets a local/loopback deployment host.
 */
export function isLocalDeploymentUrl(rawUrl: string): boolean {
  const trimmed = trimAsciiC0AndSpace(rawUrl)
  if (!trimmed || !NETWORK_OR_PROTOCOL_REL_URL_RE.test(trimmed)) return false
  let parsed: URL
  try {
    parsed = new URL(trimmed, 'https://deployment-check.invalid')
  } catch (_error) {
    return false
  }
  if (
    parsed.protocol !== 'http:' &&
    parsed.protocol !== 'https:' &&
    parsed.protocol !== 'ws:' &&
    parsed.protocol !== 'wss:'
  ) {
    return false
  }
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '')
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    IPV4_LOOPBACK_RE.test(host) ||
    host === '[::1]' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host === '[::]' ||
    host === '::'
  )
}

/** Extract an optional target URL from a `<meta http-equiv="refresh" content="...; url=...">` value. */
function extractMetaRefreshUrl(content: string): string | undefined {
  const match = /(?:^|;)\s*url\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\s]+))/i.exec(content)
  const raw = match?.[1] ?? match?.[2] ?? match?.[3]
  const trimmed = raw ? trimAsciiC0AndSpace(raw) : ''
  return trimmed || undefined
}

// Official WHATWG HTML5 section 13.2.5.78 numeric character reference C1/null remappings.
const HTML_NUMERIC_REMAP = new Map<number, number>([
  [0x00, 0xfffd],
  [0x80, 0x20ac],
  [0x82, 0x201a],
  [0x83, 0x0192],
  [0x84, 0x201e],
  [0x85, 0x2026],
  [0x86, 0x2020],
  [0x87, 0x2021],
  [0x88, 0x02c6],
  [0x89, 0x2030],
  [0x8a, 0x0160],
  [0x8b, 0x2039],
  [0x8c, 0x0152],
  [0x8e, 0x017d],
  [0x91, 0x2018],
  [0x92, 0x2019],
  [0x93, 0x201c],
  [0x94, 0x201d],
  [0x95, 0x2022],
  [0x96, 0x2013],
  [0x97, 0x2014],
  [0x98, 0x02dc],
  [0x99, 0x2122],
  [0x9a, 0x0161],
  [0x9b, 0x203a],
  [0x9c, 0x0153],
  [0x9e, 0x017e],
  [0x9f, 0x0178],
])

// Complete official WHATWG HTML5 named character reference table (all 2,125 named references,
// including 2-codepoint ligatures such as &fjlig; -> "fj"), deflate-raw compressed and base64-encoded.
const WHATWG_ENTITIES_B64 =
  'fVzZttu2zn6V7wm6tidJ5l2G3SRtmuRkOqe900ANNjVRg4en/xcAyqZ3uv4b6wNEUSRFAiAI+NWzqQq1q/Dqry9qtcarOJ1G' +
  'rXYZXiVWz1qFAV6llU3VTuNVelHDCa9yq1ZBV/62CpsWrwobz1rtUrwyXRmrLsOrOk6tCrd41WQqSq941RZto8IIr9ouX57t' +
  'tnjVdeby+9SkY9U2KtB7vLJVU6hdiVdDenvLccCrYaiKRgXDFq/GymRa7XK8mmqjdgVex+lxMPFQqqDXeB3bWUXlhsBJZyo4' +
  'r/GaWn7Ga53G06BVYPd4rW3TTsZUgwoOJ7zWY6w6jdde5zq89tu7w2sekmOE19Q6fmyqO92rwF7w5n16UeMBbz5/+VttO7yR' +
  'oQxjvIk7Fcw1XasxNm+rPNdWN2MVm7cqOBq8iS9GX6ghZ7xJY0uDVeBNqrPKqN0Bb/gLhCnepG1TNaMK7BZvsnZUocYbKmVi' +
  'tdvijW5Gbd+2o9pt8Ca3UmFZqe6KN5VNjaZ7wbRy1F9VMw0qGC+O/mKYPDvye1Vroq94Y9r0eKoG/aZtxnayH5pRFzY2KrAB' +
  '3Rz0m8may9t2Soz+z9SOWgVp5t1ZeHu8aQ19a5sI0irKTnjTNoWdNPVsKImSTm7w6/vWeEMfJah6ArbNpnRUQR/hTTtR7/+f' +
  'poZ4Y9thUFFyxRt/fk14M9EnaujKX8ue8Va+zdu37WjjMlPRdoW3f9BEqvD2G10N3v5D1xlv46LQVgVpibextSpodngbDyVN' +
  'xCe8dZ+0wluaIk94q40KuitdadYVeOvNOou3VZzaaqzS2LyS5fjk8+gbHvePHBp3KXvM/DvveHGuW5/3ndfPMSVe3TaZCuYI' +
  'Lydljbf+3A9Bb922dOE5VDJ87ica2eEJ0oRfx3zj7tweF+LUvLK2PamgPTjeR52PC6/weF+rorzdOHo3vmstoyuctinuVYSn' +
  '6AXfqyY8xd7Nhxt7d+PhpZXPpLcG09LAH91SqLxx/M4Zx/2pLQ/969iqoB/hlantnaLb0XZzZ9zq70pmigAyUsGtWz91OrZW' +
  'Rbvhxv+u9cINghvXsYLm/ILFL95dmLt08/Z8eGcvFbSrlzyp4cpsGaN0wa4LTcKM+P7d/SU44+0w2vaowiOeP71T+wDP39+r' +
  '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'

// Complete official WHATWG HTML5 legacy semicolon-optional named character references (all 106).
const HTML_LEGACY_SEMICOLON_OPTIONAL = new Set<string>([
  'AElig',
  'AMP',
  'Aacute',
  'Acirc',
  'Agrave',
  'Aring',
  'Atilde',
  'Auml',
  'COPY',
  'Ccedil',
  'ETH',
  'Eacute',
  'Ecirc',
  'Egrave',
  'Euml',
  'GT',
  'Iacute',
  'Icirc',
  'Igrave',
  'Iuml',
  'LT',
  'Ntilde',
  'Oacute',
  'Ocirc',
  'Ograve',
  'Oslash',
  'Otilde',
  'Ouml',
  'QUOT',
  'REG',
  'THORN',
  'Uacute',
  'Ucirc',
  'Ugrave',
  'Uuml',
  'Yacute',
  'aacute',
  'acirc',
  'acute',
  'aelig',
  'agrave',
  'amp',
  'aring',
  'atilde',
  'auml',
  'brvbar',
  'ccedil',
  'cedil',
  'cent',
  'copy',
  'curren',
  'deg',
  'divide',
  'eacute',
  'ecirc',
  'egrave',
  'eth',
  'euml',
  'frac12',
  'frac14',
  'frac34',
  'gt',
  'iacute',
  'icirc',
  'iexcl',
  'igrave',
  'iquest',
  'iuml',
  'laquo',
  'lt',
  'macr',
  'micro',
  'middot',
  'nbsp',
  'not',
  'ntilde',
  'oacute',
  'ocirc',
  'ograve',
  'ordf',
  'ordm',
  'oslash',
  'otilde',
  'ouml',
  'para',
  'plusmn',
  'pound',
  'quot',
  'raquo',
  'reg',
  'sect',
  'shy',
  'sup1',
  'sup2',
  'sup3',
  'szlig',
  'thorn',
  'times',
  'uacute',
  'ucirc',
  'ugrave',
  'uml',
  'uuml',
  'yacute',
  'yen',
  'yuml',
])
const HTML_MAX_LEGACY_NAME_LEN = 6

const HTML_RAWTEXT_ELEMENTS = new Set([
  'script',
  'style',
  'textarea',
  'title',
  'iframe',
  'xmp',
  'noembed',
  'noframes',
  'noscript',
  'plaintext',
])

const SVG_HTML_INTEGRATION_POINTS = new Set(['foreignobject', 'desc', 'title'])
const MATHML_HTML_INTEGRATION_POINTS = new Set(['mi', 'mo', 'mn', 'ms', 'mtext'])
const MATHML_TEXT_INTEGRATION_EXEMPT = new Set(['mglyph', 'malignmark'])
const HTML_VOID_ELEMENTS = new Set([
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

type HtmlNamespace = 'html' | 'svg' | 'math'
type StackNamespace = HtmlNamespace | 'math-text'

interface NamespaceFrame {
  tagName: string
  ns: StackNamespace
}

interface ParsedHtmlTag {
  tagName: string
  attrs: Map<string, string>
  isClosing?: boolean
  selfClosing?: boolean
}

let cachedHtmlNamedEntities: Map<string, string> | null = null

/** Inflate and memoize the WHATWG HTML5 named character reference lookup table. */
function getHtmlNamedEntities(): Map<string, string> {
  if (cachedHtmlNamedEntities) return cachedHtmlNamedEntities
  const map = new Map<string, string>()
  const decoded = inflateRawSync(Buffer.from(WHATWG_ENTITIES_B64, 'base64')).toString('utf8')
  for (const token of decoded.split(' ')) {
    const colon = token.indexOf(':')
    if (colon <= 0) continue
    const key = token.slice(0, colon)
    const val = token.slice(colon + 1)
    const dot = val.indexOf('.')
    map.set(
      key,
      dot === -1
        ? String.fromCodePoint(Number.parseInt(val, 36))
        : String.fromCodePoint(
            Number.parseInt(val.slice(0, dot), 36),
            Number.parseInt(val.slice(dot + 1), 36),
          ),
    )
  }
  cachedHtmlNamedEntities = map
  return map
}

/** Decode a numeric HTML5 character reference code point with C1/null remapping. */
function decodeHtmlNumericCodePoint(rawCodePoint: number): string {
  if (
    !Number.isFinite(rawCodePoint) ||
    rawCodePoint < 0 ||
    rawCodePoint > 0x10ffff ||
    (rawCodePoint >= 0xd800 && rawCodePoint <= 0xdfff)
  ) {
    return '\ufffd'
  }
  const mapped = HTML_NUMERIC_REMAP.get(rawCodePoint) ?? rawCodePoint
  return String.fromCodePoint(mapped)
}

/**
 * Decode WHATWG HTML5 character references (all 2,125 named references plus numeric references).
 * Pass `{ inAttribute: true }` for attribute values so HTML5 semicolon-less legacy suppression
 * before `[A-Za-z0-9=]` applies only in attribute contexts, never in ordinary HTML text.
 *
 * @param input - Raw HTML text or attribute string.
 * @param options - Context options controlling attribute-mode legacy suppression.
 * @returns Decoded string.
 */
export function decodeHtmlEntities(input: string, options: DecodeHtmlEntitiesOptions = {}): string {
  if (!input.includes('&')) return input
  const inAttribute = options.inAttribute === true
  const entities = getHtmlNamedEntities()
  return input.replace(
    /&#(\d+);?|&#[xX]([0-9a-fA-F]+);?|&([A-Za-z][A-Za-z0-9]+)(;)?/g,
    (
      match,
      dec?: string,
      hex?: string,
      named?: string,
      semi?: string,
      offset?: number,
      full?: string,
    ) => {
      if (dec !== undefined || hex !== undefined) {
        const cp = dec !== undefined ? Number.parseInt(dec, 10) : Number.parseInt(hex!, 16)
        return decodeHtmlNumericCodePoint(cp)
      }
      if (named) {
        if (semi === ';' && entities.has(named)) {
          return entities.get(named)!
        }
        // Longest-prefix match for HTML5 legacy semicolon-optional named character references.
        for (let len = Math.min(named.length, HTML_MAX_LEGACY_NAME_LEN); len >= 2; len--) {
          const prefix = named.slice(0, len)
          if (!HTML_LEGACY_SEMICOLON_OPTIONAL.has(prefix)) continue
          const rest = named.slice(len) + (semi ?? '')
          const nextChar =
            rest[0] ??
            (full && typeof offset === 'number' ? full[offset + match.length] : undefined)
          if (!inAttribute || !nextChar || !/[A-Za-z0-9=]/.test(nextChar)) {
            return `${entities.get(prefix)!}${rest}`
          }
        }
      }
      return match
    },
  )
}

/** Return the active namespace frame on top of the HTML5 foreign-content stack. */
function currentStackNamespace(stack: readonly NamespaceFrame[]): StackNamespace {
  return stack.length > 0 ? stack[stack.length - 1]!.ns : 'html'
}

/** Determine whether a MathML `<annotation-xml>` element opens an HTML integration point. */
function isMathAnnotationXmlHtmlIntegration(attrs: ReadonlyMap<string, string>): boolean {
  const enc = (attrs.get('encoding') ?? '').toLowerCase()
  return enc === 'text/html' || enc === 'application/xhtml+xml'
}

/**
 * Advance the HTML5 foreign-content / HTML-integration-point namespace stack for an opening tag
 * and return the active namespace (`'html' | 'svg' | 'math'`) that applied to this opening tag.
 */
function advanceHtmlNamespaceOnOpen(
  stack: NamespaceFrame[],
  tagName: string,
  attrs: ReadonlyMap<string, string>,
  selfClosing: boolean,
): HtmlNamespace {
  const curNs = currentStackNamespace(stack)
  if (curNs === 'html') {
    if (!selfClosing && (tagName === 'svg' || tagName === 'math')) {
      stack.push({ tagName, ns: tagName })
    }
    return 'html'
  }
  if (curNs === 'math-text') {
    // Per WHATWG HTML5 MathML text integration point rules, `<mglyph>` and `<malignmark>` remain
    // in the MathML namespace while all other child tags parse in HTML mode (and self-closing
    // `<svg/>` / `<math/>` leave the enclosing MathML text integration point intact).
    if (MATHML_TEXT_INTEGRATION_EXEMPT.has(tagName)) {
      if (!selfClosing) stack.push({ tagName, ns: 'math' })
      return 'math'
    }
    if (tagName === 'svg' || tagName === 'math') {
      if (!selfClosing) stack.push({ tagName, ns: tagName })
      return tagName
    }
    if (!HTML_VOID_ELEMENTS.has(tagName)) {
      stack.push({ tagName, ns: 'html' })
    }
    return 'html'
  }
  if (selfClosing) return curNs
  if (curNs === 'svg') {
    if (SVG_HTML_INTEGRATION_POINTS.has(tagName)) {
      stack.push({ tagName, ns: 'html' })
    } else if (tagName === 'svg' || tagName === 'math') {
      stack.push({ tagName, ns: tagName })
    }
  } else if (curNs === 'math') {
    if (MATHML_HTML_INTEGRATION_POINTS.has(tagName)) {
      stack.push({ tagName, ns: 'math-text' })
    } else if (tagName === 'annotation-xml' && isMathAnnotationXmlHtmlIntegration(attrs)) {
      stack.push({ tagName, ns: 'html' })
    } else if (tagName === 'svg' || tagName === 'math') {
      stack.push({ tagName, ns: tagName })
    }
  }
  return curNs
}

/** Pop the namespace stack back to the closest matching opening tag name. */
function popHtmlNamespaceOnClose(stack: NamespaceFrame[], tagName: string): void {
  for (let idx = stack.length - 1; idx >= 0; idx--) {
    if (stack[idx]!.tagName === tagName) {
      stack.length = idx
      return
    }
  }
}

/** Check whether a character is WHATWG ASCII whitespace. */
function isAsciiWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f'
}

/** Strip leading and trailing WHATWG ASCII C0 control and space characters (U+0000..U+0020), preserving U+00A0. */
function trimAsciiC0AndSpace(value: string): string {
  let start = 0
  let end = value.length
  while (start < end && value.charCodeAt(start) <= 0x20) start++
  while (end > start && value.charCodeAt(end - 1) <= 0x20) end--
  return value.slice(start, end)
}

/**
 * Advance past an HTML `<script>` element body following WHATWG HTML5 script-data escaped and
 * double-escaped states (so `<!--<script></script><a href="#missing">x</a>-->` stays inside script).
 */
function findHtmlScriptCloseEnd(html: string, start: number): { end: number; closed: boolean } {
  const len = html.length
  const isTagTerm = (ch: string | undefined): boolean =>
    ch !== undefined && (isAsciiWhitespace(ch) || ch === '/' || ch === '>')
  const isScriptWordAt = (pos: number): boolean =>
    html.slice(pos, pos + 6).toLowerCase() === 'script' && isTagTerm(html[pos + 6])
  const scanEndTagClose = (afterNamePos: number): { end: number; closed: boolean } => {
    const gt = html.indexOf('>', afterNamePos)
    return gt === -1 ? { end: len, closed: false } : { end: gt + 1, closed: true }
  }

  let state: 'data' | 'escaped' | 'double-escaped' = 'data'
  let dashes = 0
  let pos = start
  while (pos < len) {
    const ch = html[pos]!
    if (state === 'data') {
      if (html.startsWith('<!--', pos)) {
        state = 'escaped'
        dashes = 2
        pos += 4
        continue
      }
      if (ch === '<' && html[pos + 1] === '/' && isScriptWordAt(pos + 2)) {
        return scanEndTagClose(pos + 8)
      }
      pos++
      continue
    }
    if (ch === '-') {
      dashes = Math.min(2, dashes + 1)
      pos++
      continue
    }
    if (ch === '>' && dashes === 2) {
      state = 'data'
      dashes = 0
      pos++
      continue
    }
    dashes = 0
    if (ch === '<') {
      if (html[pos + 1] === '/' && isScriptWordAt(pos + 2)) {
        if (state === 'escaped') {
          return scanEndTagClose(pos + 8)
        }
        state = 'escaped'
        pos += 9
        continue
      }
      if (state === 'escaped' && isScriptWordAt(pos + 1)) {
        state = 'double-escaped'
        pos += 8
        continue
      }
    }
    pos++
  }
  return { end: len, closed: false }
}

/** State-machine HTML tag and attribute scanner that skips comments, rawtext bodies, and quoted `>`. */
function parseHtmlTags(html: string): ParsedHtmlTag[] {
  const tags: ParsedHtmlTag[] = []
  const len = html.length
  let i = 0
  const nsStack: NamespaceFrame[] = []
  while (i < len) {
    const lt = html.indexOf('<', i)
    if (lt === -1) break
    i = lt
    if (html.startsWith('<!--', i)) {
      const end = html.indexOf('-->', i + 4)
      i = end === -1 ? len : end + 3
      continue
    }
    if (html.startsWith('<![CDATA[', i)) {
      const end = html.indexOf(']]>', i + 9)
      i = end === -1 ? len : end + 3
      continue
    }
    const next = html[i + 1]
    if (next === '/') {
      let closeEnd = i + 2
      while (closeEnd < len && /[A-Za-z0-9:-]/.test(html[closeEnd]!)) closeEnd++
      const closeTagName = html.slice(i + 2, closeEnd).toLowerCase()
      const end = html.indexOf('>', closeEnd)
      i = end === -1 ? len : end + 1
      if (closeTagName) {
        popHtmlNamespaceOnClose(nsStack, closeTagName)
        tags.push({ tagName: closeTagName, attrs: new Map(), isClosing: true })
      }
      continue
    }
    if (next === '!' || next === '?') {
      const end = html.indexOf('>', i + 2)
      i = end === -1 ? len : end + 1
      continue
    }
    const nameStart = i + 1
    if (!next || !/[A-Za-z]/.test(next)) {
      i++
      continue
    }
    let nameEnd = nameStart + 1
    while (nameEnd < len && /[A-Za-z0-9:-]/.test(html[nameEnd]!)) nameEnd++
    const tagName = html.slice(nameStart, nameEnd).toLowerCase()
    i = nameEnd
    const attrs = new Map<string, string>()
    let selfClosing = false
    while (i < len) {
      while (i < len && isAsciiWhitespace(html[i]!)) i++
      if (i >= len) break
      if (html[i] === '>') {
        i++
        break
      }
      if (html[i] === '/' && html[i + 1] === '>') {
        selfClosing = true
        i += 2
        break
      }
      if (html[i] === '/') {
        i++
        continue
      }
      const attrStart = i
      while (
        i < len &&
        !isAsciiWhitespace(html[i]!) &&
        html[i] !== '=' &&
        html[i] !== '/' &&
        html[i] !== '>'
      ) {
        i++
      }
      const attrName = html.slice(attrStart, i).toLowerCase()
      if (!attrName) {
        i++
        continue
      }
      while (i < len && isAsciiWhitespace(html[i]!)) i++
      let rawVal = ''
      if (html[i] === '=') {
        i++
        while (i < len && isAsciiWhitespace(html[i]!)) i++
        const quote = html[i]
        if (quote === '"' || quote === "'") {
          i++
          const valStart = i
          const valEnd = html.indexOf(quote, valStart)
          if (valEnd === -1) {
            rawVal = html.slice(valStart)
            i = len
          } else {
            rawVal = html.slice(valStart, valEnd)
            i = valEnd + 1
          }
        } else {
          const valStart = i
          while (i < len && !isAsciiWhitespace(html[i]!) && html[i] !== '>') i++
          rawVal = html.slice(valStart, i)
        }
      }
      if (!attrs.has(attrName)) {
        attrs.set(attrName, decodeHtmlEntities(rawVal, { inAttribute: true }))
      }
    }
    const tagNs = advanceHtmlNamespaceOnOpen(nsStack, tagName, attrs, selfClosing)
    tags.push({ tagName, attrs, selfClosing })
    const isRawText =
      tagNs === 'html'
        ? HTML_RAWTEXT_ELEMENTS.has(tagName)
        : !selfClosing && (tagName === 'script' || tagName === 'style')
    if (isRawText) {
      if (tagName === 'plaintext') {
        i = len
        continue
      }
      if (tagNs === 'html' && tagName === 'script') {
        const res = findHtmlScriptCloseEnd(html, i)
        i = res.end
        if (res.closed) {
          popHtmlNamespaceOnClose(nsStack, tagName)
          tags.push({ tagName, attrs: new Map(), isClosing: true })
        }
        continue
      }
      const closeRe = new RegExp(`</${tagName}(?=[\\s/>])[^>]*>`, 'gi')
      closeRe.lastIndex = i
      const closeMatch = closeRe.exec(html)
      if (closeMatch) {
        i = closeMatch.index + closeMatch[0].length
        popHtmlNamespaceOnClose(nsStack, tagName)
        tags.push({ tagName, attrs: new Map(), isClosing: true })
      } else {
        i = len
      }
    }
  }
  return tags
}

/**
 * Parse HTML `srcset` comma-separated URL candidates cleanly.
 *
 * @param srcset - Raw `srcset` attribute value.
 * @returns List of trimmed candidate URLs.
 */
export function parseSrcsetUrls(srcset: string): string[] {
  const urls: string[] = []
  let i = 0
  const len = srcset.length
  while (i < len) {
    while (i < len && (srcset[i] === ',' || isAsciiWhitespace(srcset[i]!))) i++
    if (i >= len) break
    const urlStart = i
    while (i < len && !isAsciiWhitespace(srcset[i]!)) i++
    const token = srcset.slice(urlStart, i)
    if (token.endsWith(',')) {
      const clean = trimAsciiC0AndSpace(token.replace(/,+$/, ''))
      if (clean) urls.push(clean)
      continue
    }
    const clean = trimAsciiC0AndSpace(token)
    if (clean) urls.push(clean)
    let paren = 0
    while (i < len) {
      const ch = srcset[i++]!
      if (ch === '(') paren++
      else if (ch === ')' && paren > 0) paren--
      else if (ch === ',' && paren === 0) break
    }
  }
  return urls
}

/**
 * Extract active URL references, fragment anchors, and `<base href>` from an HTML document.
 * Inert `<template>` contents are skipped (honoring HTML vs SVG/MathML integration-point rules).
 *
 * @param html - HTML document text.
 * @returns Collected references, anchors, and optional `<base href>`.
 */
export function collectHtmlInfo(html: string): ParsedHtmlInfo {
  const refs: HtmlReference[] = []
  const deploymentUrls: HtmlDeploymentUrl[] = []
  const anchors = new Set<string>()
  const seenElementIds = new Set<string>()
  const duplicateIdSet = new Set<string>()
  let seenBody = false
  let baseHref: string | undefined
  let templateDepth = 0
  const nsStack: NamespaceFrame[] = []
  const pushDeploymentUrl = (
    kind: string,
    tagName: string,
    attribute: string,
    rawUrl: string,
  ): void => {
    deploymentUrls.push({ kind, tagName, attribute, rawUrl })
  }
  for (const { tagName, attrs, isClosing, selfClosing } of parseHtmlTags(html)) {
    if (isClosing) {
      popHtmlNamespaceOnClose(nsStack, tagName)
      if (tagName === 'template' && templateDepth > 0) templateDepth--
      continue
    }
    const tagNs = advanceHtmlNamespaceOnOpen(nsStack, tagName, attrs, Boolean(selfClosing))
    const inForeign = tagNs !== 'html'
    // Everything inside `<template>` is inert template content (neither active document anchors
    // nor active document links/base). HTML (including HTML integration points like `<svg><foreignObject>`
    // and `<math><mtext>`) ignores trailing `/` on non-void `<template />`, whereas foreign SVG/MathML
    // content honors XML self-closing syntax.
    const opensTemplate = tagName === 'template' && !(inForeign && selfClosing)
    if (templateDepth > 0) {
      if (opensTemplate) templateDepth++
      continue
    }
    const id = attrs.get('id')
    if (id) {
      anchors.add(id)
      if (seenElementIds.has(id)) {
        duplicateIdSet.add(id)
      } else {
        seenElementIds.add(id)
      }
    }
    if (tagName === 'template') {
      if (opensTemplate) templateDepth++
      continue
    }
    if (tagName === 'body') {
      seenBody = true
    } else if (tagName === 'base' && !seenBody && baseHref === undefined) {
      const href = trimAsciiC0AndSpace(attrs.get('href') ?? '')
      if (href) {
        baseHref = href
        pushDeploymentUrl('base href', 'base', 'href', href)
      }
    } else if (tagName === 'a') {
      const name = attrs.get('name')
      if (name) anchors.add(name)
      const href = trimAsciiC0AndSpace(attrs.get('href') ?? '')
      if (href) {
        refs.push({ kind: 'internal link', targetType: 'anchor', rawUrl: href })
        pushDeploymentUrl('link href', 'a', 'href', href)
      }
    } else if (tagName === 'img') {
      const src = trimAsciiC0AndSpace(attrs.get('src') ?? '')
      if (src) {
        refs.push({ kind: 'image', targetType: 'asset', rawUrl: src })
        pushDeploymentUrl('image src', 'img', 'src', src)
      }
      const srcset = attrs.get('srcset')
      if (srcset) {
        for (const url of parseSrcsetUrls(srcset)) {
          refs.push({ kind: 'image srcset', targetType: 'asset', rawUrl: url })
          pushDeploymentUrl('image srcset', 'img', 'srcset', url)
        }
      }
    } else if (tagName === 'source') {
      const src = trimAsciiC0AndSpace(attrs.get('src') ?? '')
      if (src) {
        refs.push({ kind: 'media source', targetType: 'asset', rawUrl: src })
        pushDeploymentUrl('media source', 'source', 'src', src)
      }
      const srcset = attrs.get('srcset')
      if (srcset) {
        for (const url of parseSrcsetUrls(srcset)) {
          refs.push({ kind: 'source srcset', targetType: 'asset', rawUrl: url })
          pushDeploymentUrl('source srcset', 'source', 'srcset', url)
        }
      }
    } else if (tagName === 'video') {
      const src = trimAsciiC0AndSpace(attrs.get('src') ?? '')
      if (src) {
        refs.push({ kind: 'video', targetType: 'asset', rawUrl: src })
        pushDeploymentUrl('video src', 'video', 'src', src)
      }
      const poster = trimAsciiC0AndSpace(attrs.get('poster') ?? '')
      if (poster) {
        refs.push({ kind: 'video poster', targetType: 'asset', rawUrl: poster })
        pushDeploymentUrl('video poster', 'video', 'poster', poster)
      }
    } else if (tagName === 'audio') {
      const src = trimAsciiC0AndSpace(attrs.get('src') ?? '')
      if (src) {
        refs.push({ kind: 'audio', targetType: 'asset', rawUrl: src })
        pushDeploymentUrl('audio src', 'audio', 'src', src)
      }
    } else if (tagName === 'track') {
      const src = trimAsciiC0AndSpace(attrs.get('src') ?? '')
      if (src) {
        refs.push({ kind: 'media track', targetType: 'asset', rawUrl: src })
        pushDeploymentUrl('media track', 'track', 'src', src)
      }
    } else if (tagName === 'embed') {
      const src = trimAsciiC0AndSpace(attrs.get('src') ?? '')
      if (src) {
        refs.push({ kind: 'embedded asset', targetType: 'asset', rawUrl: src })
        pushDeploymentUrl('embedded asset', 'embed', 'src', src)
      }
    } else if (tagName === 'iframe') {
      const src = trimAsciiC0AndSpace(attrs.get('src') ?? '')
      if (src) {
        refs.push({ kind: 'iframe', targetType: 'embedded', rawUrl: src })
        pushDeploymentUrl('iframe src', 'iframe', 'src', src)
      }
    } else if (tagName === 'object') {
      const data = trimAsciiC0AndSpace(attrs.get('data') ?? '')
      if (data) {
        refs.push({ kind: 'object data', targetType: 'embedded', rawUrl: data })
        pushDeploymentUrl('object data', 'object', 'data', data)
      }
    } else if (tagName === 'input') {
      if ((attrs.get('type') ?? '').toLowerCase() === 'image') {
        const src = trimAsciiC0AndSpace(attrs.get('src') ?? '')
        if (src) {
          refs.push({ kind: 'image input', targetType: 'asset', rawUrl: src })
          pushDeploymentUrl('image input src', 'input', 'src', src)
        }
      }
      const formaction = trimAsciiC0AndSpace(attrs.get('formaction') ?? '')
      if (formaction) {
        pushDeploymentUrl('input formaction', 'input', 'formaction', formaction)
      }
    } else if (tagName === 'area') {
      const href = trimAsciiC0AndSpace(attrs.get('href') ?? '')
      if (href) {
        refs.push({ kind: 'image map area', targetType: 'anchor', rawUrl: href })
        pushDeploymentUrl('image map area href', 'area', 'href', href)
      }
    } else if (tagName === 'script') {
      const src = trimAsciiC0AndSpace(attrs.get('src') ?? '')
      if (src) {
        refs.push({ kind: 'script', targetType: 'asset', rawUrl: src })
        pushDeploymentUrl('script src', 'script', 'src', src)
      }
    } else if (tagName === 'link') {
      const relTokens = (attrs.get('rel') ?? '')
        .toLowerCase()
        .split(/[\t\n\f\r ]+/)
        .filter(Boolean)
      const href = trimAsciiC0AndSpace(attrs.get('href') ?? '')
      if (!href) continue
      if (relTokens.some((tok) => LINK_ASSET_RELS.has(tok))) {
        refs.push({ kind: 'link asset', targetType: 'asset', rawUrl: href })
      }
      const linkKind = relTokens.includes('canonical') ? 'canonical link' : 'link href'
      pushDeploymentUrl(linkKind, 'link', 'href', href)
    } else if (tagName === 'form') {
      const action = trimAsciiC0AndSpace(attrs.get('action') ?? '')
      if (action) {
        pushDeploymentUrl('form action', 'form', 'action', action)
      }
    } else if (tagName === 'button') {
      const formaction = trimAsciiC0AndSpace(attrs.get('formaction') ?? '')
      if (formaction) {
        pushDeploymentUrl('button formaction', 'button', 'formaction', formaction)
      }
    } else if (tagName === 'meta') {
      const content = trimAsciiC0AndSpace(attrs.get('content') ?? '')
      if (!content) continue
      const metaKey = (attrs.get('property') ?? attrs.get('name') ?? '').trim().toLowerCase()
      if (metaKey && META_DEPLOYMENT_URL_KEYS.has(metaKey)) {
        pushDeploymentUrl(`${metaKey} meta`, 'meta', 'content', content)
      } else if ((attrs.get('http-equiv') ?? '').trim().toLowerCase() === 'refresh') {
        const refreshUrl = extractMetaRefreshUrl(content)
        if (refreshUrl) {
          pushDeploymentUrl('meta refresh url', 'meta', 'content', refreshUrl)
        }
      }
    }
  }
  return { refs, deploymentUrls, anchors, duplicateIds: [...duplicateIdSet], baseHref }
}
