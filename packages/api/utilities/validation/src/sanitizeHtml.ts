/**
 * Parser-backed allowlist HTML sanitizer using `parse5` (WHATWG HTML5 parser).
 *
 * Unlike regex sanitizers — which are vulnerable to nested-tag reconstruction
 * (`<scr<script>ipt>`), HTML-entity-obfuscated schemes (`&#106;avascript:`),
 * SVG/MathML namespace transitions, and unclosed tags — this module parses the
 * input into a real HTML5 fragment AST, drops foreign namespaces and dangerous
 * subtrees, filters elements and attributes against an explicit allowlist,
 * validates URL schemes, and re-serializes escaped HTML.
 *
 * @module
 */

import { type DefaultTreeAdapterTypes, parseFragment } from 'parse5'

const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml'

/** Void elements serialized without a closing tag. */
const VOID_ELEMENTS = new Set([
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

/** Safe raster image `data:` URI pattern (explicitly excludes `image/svg+xml` and non-image payloads). */
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|gif|webp|avif);base64,[a-z0-9+/=\s]+$/i

/** Attributes whose values are interpreted as URLs and must pass scheme checks. */
const URL_ATTRIBUTES = new Set([
  'href',
  'src',
  'srcset',
  'cite',
  'poster',
  'action',
  'formaction',
  'background',
  'data',
  'xlink:href',
])

/** Elements whose entire subtree (not just the tag) is removed. */
const DEFAULT_DROP_CONTENT_TAGS: readonly string[] = [
  'script',
  'style',
  'noscript',
  'template',
  'iframe',
  'object',
  'embed',
  'applet',
  'svg',
  'math',
  'frame',
  'frameset',
  'xmp',
  'textarea',
  'title',
  'head',
  'meta',
  'link',
  'base',
  'form',
]

/** Safe `target` attribute values permitted on links. */
const ALLOWED_LINK_TARGETS = new Set(['_blank', '_self'])

/**
 * Built-in named HTML sanitization policies.
 *
 * - `'rich-text'` — formatting, headings, lists, blockquotes, code, links, images, and tables.
 * - `'signature'` — compact inline/block formatting for email signatures (`p`, `br`, `div`, `span`, `strong`, `b`, `em`, `i`, `u`, `small`, `a`, `img`, `hr`).
 * - `'plain'` — strips all markup (dropping dangerous subtrees) and returns escaped text.
 */
export type HtmlSanitizePolicyName = 'rich-text' | 'signature' | 'plain'

/**
 * Explicit allowlist policy for {@link sanitizeHtml}.
 */
export interface HtmlSanitizePolicy {
  /** Base named policy to inherit defaults from before applying overrides. */
  extends?: HtmlSanitizePolicyName
  /** Lowercased HTML tag names allowed in the output. */
  allowedTags?: readonly string[]
  /**
   * Allowed attributes per tag name, plus `'*'` for global attributes.
   * Event-handler attributes (`on*`) are always rejected regardless of policy.
   */
  allowedAttributes?: Readonly<Record<string, readonly string[]>>
  /**
   * Allowed URL schemes (with trailing colon, e.g. `['https:', 'http:', 'mailto:', 'tel:']`).
   * Defaults to `['http:', 'https:', 'mailto:', 'tel:']`.
   */
  allowedSchemes?: readonly string[]
  /**
   * Optional per-tag URL scheme allowlists overriding `allowedSchemes` for that
   * tag (for example `{ img: ['https:', 'http:', 'cid:'] }` so `cid:` is
   * allowed on images without allowing it on `<a href>`).
   */
  allowedSchemesByTag?: Readonly<Record<string, readonly string[]>>
  /**
   * When `true`, allows safe base64 raster `data:image/*` URLs (`png`, `jpeg`,
   * `gif`, `webp`, `avif`) ONLY on `<img src>` (explicitly rejecting
   * `data:image/svg+xml`, `data:text/html`, and `data:` on links or other tags).
   * Defaults to `false`.
   */
  allowSafeDataImages?: boolean
  /**
   * Whether relative URLs (such as `/path`, `./file`, `#section`) are allowed.
   * Protocol-relative URLs (`//example.com`, `/\example.com`) are rejected.
   * Defaults to `true`.
   */
  allowRelativeUrls?: boolean
  /**
   * Tags whose opening/closing tags AND inner content are completely removed.
   * Defaults to dangerous/active elements (`script`, `style`, `iframe`, `svg`, `math`, etc.).
   */
  dropContentTags?: readonly string[]
  /**
   * When `true` (default), links with `target="_blank"` automatically receive
   * `rel="noopener noreferrer"` to prevent tabnabbing.
   */
  forceRelOnBlankTarget?: boolean
}

interface ResolvedPolicy {
  allowedTags: Set<string>
  allowedAttributes: Map<string, Set<string>>
  globalAttributes: Set<string>
  allowedSchemes: Set<string>
  allowedSchemesByTag: Map<string, Set<string>>
  allowSafeDataImages: boolean
  allowRelativeUrls: boolean
  dropContentTags: Set<string>
  forceRelOnBlankTarget: boolean
}

const DEFAULT_SCHEMES: readonly string[] = ['http:', 'https:', 'mailto:', 'tel:']

/**
 * Built-in named sanitization policies.
 */
export const HTML_SANITIZE_POLICIES: Readonly<
  Record<
    HtmlSanitizePolicyName,
    Required<Omit<HtmlSanitizePolicy, 'extends' | 'allowedSchemesByTag' | 'allowSafeDataImages'>>
  >
> = {
  'rich-text': {
    allowedTags: [
      'p',
      'br',
      'div',
      'span',
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'strong',
      'b',
      'em',
      'i',
      'u',
      's',
      'del',
      'ins',
      'sub',
      'sup',
      'small',
      'mark',
      'code',
      'pre',
      'blockquote',
      'ul',
      'ol',
      'li',
      'dl',
      'dt',
      'dd',
      'hr',
      'a',
      'img',
      'table',
      'thead',
      'tbody',
      'tfoot',
      'tr',
      'th',
      'td',
      'caption',
      'colgroup',
      'col',
      'figure',
      'figcaption',
      'wbr',
    ],
    allowedAttributes: {
      '*': ['dir', 'lang', 'title'],
      a: ['href', 'target', 'rel'],
      img: ['src', 'alt', 'width', 'height'],
      blockquote: ['cite'],
      ol: ['start', 'reversed'],
      th: ['colspan', 'rowspan', 'scope'],
      td: ['colspan', 'rowspan'],
      col: ['span'],
      colgroup: ['span'],
    },
    allowedSchemes: DEFAULT_SCHEMES,
    allowRelativeUrls: true,
    dropContentTags: DEFAULT_DROP_CONTENT_TAGS,
    forceRelOnBlankTarget: true,
  },
  signature: {
    allowedTags: [
      'p',
      'br',
      'div',
      'span',
      'strong',
      'b',
      'em',
      'i',
      'u',
      'small',
      'a',
      'img',
      'hr',
    ],
    allowedAttributes: {
      '*': ['dir', 'lang', 'title'],
      a: ['href', 'target', 'rel'],
      img: ['src', 'alt', 'width', 'height'],
    },
    allowedSchemes: DEFAULT_SCHEMES,
    allowRelativeUrls: true,
    dropContentTags: DEFAULT_DROP_CONTENT_TAGS,
    forceRelOnBlankTarget: true,
  },
  plain: {
    allowedTags: [],
    allowedAttributes: {},
    allowedSchemes: DEFAULT_SCHEMES,
    allowRelativeUrls: true,
    dropContentTags: DEFAULT_DROP_CONTENT_TAGS,
    forceRelOnBlankTarget: true,
  },
}

/**
 * Resolves a named or custom HTML sanitization policy into normalized lookup sets.
 *
 * @param policy - Policy name or custom policy configuration.
 * @returns Normalized policy sets used during AST serialization.
 */
function resolvePolicy(policy: HtmlSanitizePolicyName | HtmlSanitizePolicy): ResolvedPolicy {
  const baseName: HtmlSanitizePolicyName =
    typeof policy === 'string' ? policy : (policy.extends ?? 'rich-text')
  const base = HTML_SANITIZE_POLICIES[baseName] ?? HTML_SANITIZE_POLICIES['rich-text']
  const overrides: HtmlSanitizePolicy = typeof policy === 'string' ? {} : policy

  const allowedTags = new Set(
    (overrides.allowedTags ?? base.allowedTags).map((t) => t.toLowerCase()),
  )
  const attrRecord = overrides.allowedAttributes ?? base.allowedAttributes
  const allowedAttributes = new Map<string, Set<string>>()
  const globalAttributes = new Set<string>()

  for (const [tag, attrs] of Object.entries(attrRecord)) {
    const normalized = new Set(attrs.map((a) => a.toLowerCase()))
    if (tag === '*') {
      for (const attr of normalized) globalAttributes.add(attr)
    } else {
      allowedAttributes.set(tag.toLowerCase(), normalized)
    }
  }

  const normalizeSchemes = (schemes: readonly string[]): Set<string> =>
    new Set(
      schemes.map((s) => {
        const lower = s.trim().toLowerCase()
        return lower.endsWith(':') ? lower : `${lower}:`
      }),
    )

  const allowedSchemes = normalizeSchemes(overrides.allowedSchemes ?? base.allowedSchemes)
  const allowedSchemesByTag = new Map<string, Set<string>>()
  if (overrides.allowedSchemesByTag) {
    for (const [tag, schemes] of Object.entries(overrides.allowedSchemesByTag)) {
      allowedSchemesByTag.set(tag.toLowerCase(), normalizeSchemes(schemes))
    }
  }

  const dropContentTags = new Set(
    (overrides.dropContentTags ?? base.dropContentTags).map((t) => t.toLowerCase()),
  )

  return {
    allowedTags,
    allowedAttributes,
    globalAttributes,
    allowedSchemes,
    allowedSchemesByTag,
    allowSafeDataImages: overrides.allowSafeDataImages ?? false,
    allowRelativeUrls: overrides.allowRelativeUrls ?? base.allowRelativeUrls,
    dropContentTags,
    forceRelOnBlankTarget: overrides.forceRelOnBlankTarget ?? base.forceRelOnBlankTarget,
  }
}

/**
 * Escapes HTML special characters in text nodes.
 *
 * @param value - Raw text node content.
 * @returns HTML-escaped text.
 */
function escapeText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * Escapes HTML special characters in double-quoted attribute values.
 *
 * @param value - Raw attribute value.
 * @returns Escaped attribute value.
 */
function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/**
 * Validates that a URL attribute value uses an allowed scheme or safe relative path.
 *
 * @param raw - Raw URL string from an element attribute.
 * @param policy - Resolved sanitization policy.
 * @returns `true` if the URL is safe to retain.
 */
function isSafeUrl(raw: string, tag: string, attrName: string, policy: ResolvedPolicy): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return false

  // Strip ASCII control characters and whitespace before scheme inspection
  // (browsers ignore tabs/newlines/control chars inside URL schemes).
  let normalized = ''
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i)
    if (code > 0x20 && code !== 0x7f) {
      normalized += trimmed[i]
    }
  }

  if (!normalized) return false

  // Reject protocol-relative URLs (//evil.com, /\evil.com, \\evil.com) to prevent cross-origin loads.
  if (/^[/\\]{2}/.test(normalized)) return false

  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*:)/.exec(normalized)
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase()
    if (
      scheme === 'data:' &&
      policy.allowSafeDataImages &&
      tag === 'img' &&
      attrName === 'src' &&
      SAFE_DATA_IMAGE_RE.test(normalized)
    ) {
      return true
    }
    const tagSchemes = policy.allowedSchemesByTag.get(tag) ?? policy.allowedSchemes
    return tagSchemes.has(scheme)
  }

  // No scheme: relative path, query, or fragment.
  return policy.allowRelativeUrls
}

/**
 * Validates every candidate URL inside a `srcset` attribute value.
 *
 * @param raw - Raw `srcset` attribute value.
 * @param tag - Lowercased element tag name.
 * @param policy - Resolved sanitization policy.
 * @returns `true` only when every candidate URL passes scheme checks.
 */
function isSafeSrcset(raw: string, tag: string, policy: ResolvedPolicy): boolean {
  const candidates = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  if (candidates.length === 0) return false
  return candidates.every((entry) => {
    const urlPart = entry.split(/\s+/)[0] ?? ''
    return isSafeUrl(urlPart, tag, 'src', policy)
  })
}

/**
 * Sanitizes an inline `style` attribute value when a policy explicitly allows
 * `style`, keeping only safe CSS declarations and rejecting `url()`,
 * `image-set()`, `@import`, `expression()`, `behavior`, `-moz-binding`,
 * CSS backslash escapes, and overlay-hijacking `position: fixed`/`sticky` or
 * `z-index` declarations.
 *
 * @param raw - Raw inline CSS style text.
 * @returns Sanitized CSS declaration list, or `''` when nothing safe remains.
 */
function sanitizeInlineStyle(raw: string): string {
  const safe: string[] = []
  // Strip CSS comments up front so comment-splitting cannot hide `url(` or `fixed`.
  const uncommented = raw.replace(/\/\*[\s\S]*?\*\//g, '')
  for (const part of uncommented.split(';')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const colon = trimmed.indexOf(':')
    if (colon <= 0) continue
    const prop = trimmed.slice(0, colon).trim().toLowerCase()
    const val = trimmed.slice(colon + 1).trim()
    if (!prop || !val) continue
    if (!/^[a-z-]+$/.test(prop)) continue
    // Reject overlay/clickjacking/binding properties outright.
    if (
      prop === 'behavior' ||
      prop === '-moz-binding' ||
      prop === 'z-index' ||
      prop === 'content'
    ) {
      continue
    }
    // Reject backslash CSS escapes (which hide `url(` as `\75rl(`), external fetches, and legacy script expressions.
    if (
      val.includes('\\') ||
      /(?:url|image-set|-webkit-image-set|expression|javascript|vbscript|data\s*:|@import|attr)\s*\(?/i.test(
        val,
      )
    ) {
      continue
    }
    if (prop === 'position' && /\b(?:fixed|sticky)\b/i.test(val)) {
      continue
    }
    safe.push(`${prop}: ${val}`)
  }
  return safe.join('; ')
}

/**
 * Type guard for parse5 element nodes.
 *
 * @param node - Parsed HTML AST node.
 * @returns `true` when the node is an element.
 */
function isElement(node: DefaultTreeAdapterTypes.Node): node is DefaultTreeAdapterTypes.Element {
  return 'tagName' in node
}

/**
 * Type guard for parse5 text nodes.
 *
 * @param node - Parsed HTML AST node.
 * @returns `true` when the node is a text node.
 */
function isTextNode(node: DefaultTreeAdapterTypes.Node): node is DefaultTreeAdapterTypes.TextNode {
  return node.nodeName === '#text'
}

/**
 * Recursively serializes parsed HTML nodes using only allowlisted elements and attributes.
 *
 * @param nodes - Child nodes to serialize.
 * @param policy - Resolved sanitization policy.
 * @returns Sanitized HTML string.
 */
function serializeNodes(
  nodes: readonly DefaultTreeAdapterTypes.ChildNode[],
  policy: ResolvedPolicy,
): string {
  let out = ''
  for (const node of nodes) {
    if (isTextNode(node)) {
      out += escapeText(node.value)
      continue
    }
    if (!isElement(node)) {
      // Comments, doctypes, etc. are dropped.
      continue
    }

    // Drop foreign namespaces (SVG, MathML) completely to avoid namespace-switch mXSS.
    if (node.namespaceURI !== HTML_NAMESPACE) {
      continue
    }

    const tag = node.tagName.toLowerCase()
    if (policy.dropContentTags.has(tag)) {
      continue
    }

    if (!policy.allowedTags.has(tag)) {
      if (node.childNodes && node.childNodes.length > 0) {
        out += serializeNodes(node.childNodes, policy)
      }
      continue
    }

    const tagAllowedAttrs = policy.allowedAttributes.get(tag)
    const serializedAttrs: Array<[string, string]> = []
    let hasBlankTarget = false
    let relIndex = -1

    for (const attr of node.attrs) {
      const name = attr.name.toLowerCase()
      // Never allow event-handler attributes or style attributes via wildcard bypass.
      if (name.startsWith('on')) continue
      const permitted = policy.globalAttributes.has(name) || (tagAllowedAttrs?.has(name) ?? false)
      if (!permitted) continue

      if (URL_ATTRIBUTES.has(name)) {
        const trimmedUrl = attr.value.trim()
        const safe =
          name === 'srcset'
            ? isSafeSrcset(trimmedUrl, tag, policy)
            : isSafeUrl(trimmedUrl, tag, name, policy)
        if (!safe) continue
        serializedAttrs.push([name, trimmedUrl])
        continue
      }

      if (name === 'style') {
        const cleanedStyle = sanitizeInlineStyle(attr.value)
        if (!cleanedStyle) continue
        serializedAttrs.push([name, cleanedStyle])
        continue
      }

      if (tag === 'a' && name === 'target') {
        const target = attr.value.trim().toLowerCase()
        if (!ALLOWED_LINK_TARGETS.has(target)) continue
        if (target === '_blank') hasBlankTarget = true
        serializedAttrs.push([name, target])
        continue
      }

      if (tag === 'a' && name === 'rel') {
        relIndex = serializedAttrs.length
        serializedAttrs.push([name, attr.value])
        continue
      }

      serializedAttrs.push([name, attr.value])
    }

    if (tag === 'a' && hasBlankTarget && policy.forceRelOnBlankTarget) {
      const existing =
        relIndex >= 0
          ? serializedAttrs[relIndex][1]
              .split(/\s+/)
              .map((t) => t.trim().toLowerCase())
              .filter(Boolean)
          : []
      const tokens = new Set(existing)
      tokens.add('noopener')
      tokens.add('noreferrer')
      const relValue = [...tokens].join(' ')
      if (relIndex >= 0) {
        serializedAttrs[relIndex][1] = relValue
      } else {
        serializedAttrs.push(['rel', relValue])
      }
    }

    const attrString = serializedAttrs
      .map(([name, value]) => ` ${name}="${escapeAttribute(value)}"`)
      .join('')

    if (VOID_ELEMENTS.has(tag)) {
      out += `<${tag}${attrString}>`
    } else {
      const inner = node.childNodes ? serializeNodes(node.childNodes, policy) : ''
      out += `<${tag}${attrString}>${inner}</${tag}>`
    }
  }
  return out
}

/**
 * Sanitizes user-authored HTML using a real WHATWG HTML5 fragment parser
 * (`parse5`) and a strict element/attribute/URL-scheme allowlist.
 *
 * Safe to call on raw user-supplied HTML (rich-text posts, comments, email
 * bodies, signatures) before persisting to a database or embedding in a page.
 *
 * @param html - Raw HTML string to sanitize (`null`/`undefined`/non-string returns `''`).
 * @param policy - Named preset (`'rich-text'` default, `'signature'`, `'plain'`) or a custom {@link HtmlSanitizePolicy}.
 * @returns Sanitized HTML string containing only allowlisted markup.
 */
export function sanitizeHtml(
  html: string | null | undefined,
  policy: HtmlSanitizePolicyName | HtmlSanitizePolicy = 'rich-text',
): string {
  if (typeof html !== 'string' || html.length === 0) return ''
  const resolved = resolvePolicy(policy)
  const fragment = parseFragment(html)
  return serializeNodes(fragment.childNodes, resolved)
}
