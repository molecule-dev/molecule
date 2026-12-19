/**
 * Footer helpers shared by the {@link AppFooter} component.
 *
 * @module
 */

import type { LegalDocumentKey } from './types.js'

/**
 * HTML-escapes an interpolation value before it enters a translation whose
 * result is rendered as HTML (`innerHTML`, the exact trust model React's
 * reference renders with through `dangerouslySetInnerHTML`). The DOM escapes
 * text children automatically but NOT values interpolated into HTML strings —
 * an `appName` containing markup would otherwise execute inside the legal
 * content.
 *
 * @param value - The raw interpolation value.
 * @returns The value with markup turned into inert entities.
 */
export const escapeHtml = (value: string): string =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')

/**
 * Whether an href points off-app (a `http`/`https` URL) and must therefore
 * render as a plain `target="_blank"` anchor instead of an in-app router link.
 *
 * @param href - The URL or in-app path.
 * @returns True for `http`/`https` URLs (case-insensitive).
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
