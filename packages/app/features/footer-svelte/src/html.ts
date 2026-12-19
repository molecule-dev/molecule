/**
 * HTML helpers for the footer's app-name interpolation.
 *
 * Svelte escapes text children and `{expression}` text automatically but NOT
 * values interpolated into a raw-HTML string — the same gap React has
 * between text children and `dangerouslySetInnerHTML`. An `appName` containing
 * markup would otherwise execute inside the legal content, so it is escaped
 * before it enters a translation whose result is rendered as HTML.
 *
 * @module
 */

/**
 * HTML-escapes an interpolation value before it enters a translation whose
 * result is rendered as HTML (Svelte's raw-HTML block, React's
 * `dangerouslySetInnerHTML`). Both frameworks' footers escape with the same
 * entities, so the rendered legal HTML is byte-identical for the same input.
 *
 * @param value - The raw interpolation value.
 * @returns The value with `&`, `<`, `>`, `"` and `'` replaced by their entities.
 */
export const escapeHtml = (value: string): string =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')

import type { LegalDocumentKey } from './types.js'

/** A parsed node from app-supplied legal HTML rendered declaratively in Svelte. */
export type LegalHtmlNode =
  | { kind: 'text'; text: string }
  | { kind: 'element'; tag: string; attrs: Record<string, string>; children: LegalHtmlNode[] }

/** HTML void elements that must not carry children. */
export const VOID_HTML_TAGS: ReadonlySet<string> = new Set([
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
  'source',
  'track',
  'wbr',
])

/**
 * Converts a DOM `NodeList` into declarative {@link LegalHtmlNode} values.
 *
 * @param list - Child nodes from a parsed document fragment.
 * @returns Plain node tree for Svelte template rendering.
 */
function convertDomNodes(list: ArrayLike<Node>): LegalHtmlNode[] {
  const out: LegalHtmlNode[] = []
  for (let i = 0; i < list.length; i += 1) {
    const node = list[i]!
    if (node.nodeType === 3) {
      out.push({ kind: 'text', text: node.textContent ?? '' })
    } else if (node.nodeType === 1) {
      const el = node as Element
      const tag = el.tagName.toLowerCase()
      const attrs: Record<string, string> = {}
      for (let j = 0; j < el.attributes.length; j += 1) {
        const attr = el.attributes[j]!
        attrs[attr.name] = attr.value
      }
      out.push({
        kind: 'element',
        tag,
        attrs,
        children: VOID_HTML_TAGS.has(tag) ? [] : convertDomNodes(el.childNodes),
      })
    }
  }
  return out
}

/**
 * Parses app-supplied legal HTML from the i18n catalog into declarative
 * {@link LegalHtmlNode} entries so `LegalModal` renders real elements without
 * `{@html}` or imperative DOM insertion.
 *
 * @param html - Legal HTML string with `appName` already HTML-escaped.
 * @returns Parsed node list (empty when `DOMParser` is unavailable or `html` is blank).
 */
export function parseLegalHtml(html: string): LegalHtmlNode[] {
  if (!html.trim() || typeof DOMParser === 'undefined') return []
  const doc = new DOMParser().parseFromString(html, 'text/html')
  return convertDomNodes(doc.body.childNodes)
}

/**
 * Whether an href points at an external site (an `http`/`https` URL) and is
 * therefore rendered as a plain `target="_blank"` anchor instead of an
 * in-app link.
 *
 * @param href - The About-link target.
 * @returns Whether the href starts with an `http`/`https` scheme.
 */
export const isExternalHref = (href: string): boolean => /^https?:\/\//i.test(href)

/**
 * Extracts a normalized host name (without leading `www.`) from an `http(s)` URL.
 *
 * @param href - Candidate URL string.
 * @returns Lowercased hostname or `null` when invalid or non-HTTP(S).
 */
function normalizeHost(href: string): string | null {
  try {
    const url = new URL(href)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.hostname.replace(/^www\./i, '').toLowerCase()
  } catch (_error) {
    /* Non-URL strings (e.g. relative paths or malformed hrefs) return null. */
    return null
  }
}

/**
 * Maps an anchor `href` inside a legal document to the corresponding modal
 * document key when it targets a relative/hash path or the same site host.
 *
 * @param href - Anchor `href` attribute value.
 * @param siteHref - Optional app website URL used to recognize same-site links.
 * @returns Matching legal document key, or `null` for external/non-legal links.
 */
export function resolveLegalDocumentLink(href: string, siteHref?: string): LegalDocumentKey | null {
  const trimmed = href.trim()
  if (!trimmed) return null
  let targetPath: string
  if (trimmed.startsWith('#')) {
    targetPath = trimmed.slice(1)
  } else if (trimmed.startsWith('/')) {
    targetPath = trimmed.split(/[?#]/)[0] ?? ''
  } else {
    const linkHost = normalizeHost(trimmed)
    const allowedHost = siteHref ? normalizeHost(siteHref) : null
    if (!linkHost || !allowedHost || linkHost !== allowedHost) return null
    try {
      targetPath = new URL(trimmed).pathname
    } catch (_error) {
      /* Unparseable href falls through to normal browser link navigation. */
      return null
    }
  }
  const normalized = targetPath.replace(/^\/+|\/+$/g, '').toLowerCase()
  if (normalized === 'privacy' || normalized === 'privacy-policy') return 'privacyPolicy'
  if (
    normalized === 'terms' ||
    normalized === 'terms-of-service' ||
    normalized === 'terms-and-conditions'
  ) {
    return 'termsOfService'
  }
  return null
}
