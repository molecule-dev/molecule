/**
 * Configured-secret detection across paths, buffers, and text, plus diagnostic redaction.
 *
 * @module
 */

import { decodeHtmlEntities } from './html.js'
import type { ConfiguredSecret, SanitizeUrlOptions, SecretEnvMap } from './types.js'

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
  /\bsk-[A-Za-z0-9_-]{24,}\b/g,
  /\bghp_[A-Za-z0-9]{30,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
]

const PUBLIC_ENV_NAMES = new Set([
  'SITE_URL',
  'SITE_TITLE',
  'SITE_DESCRIPTION',
  'BASE_PATH',
  'NODE_ENV',
  'PATH',
  'HOME',
  'USER',
  'LANG',
  'TZ',
  'PWD',
  'SHELL',
  'TERM',
  'CI',
  'PORT',
  'HOST',
])

const SECRET_ENV_NAME_RE =
  /(?:^|_)(?:API_KEY|SECRET|TOKEN|PRIVATE_KEY|PASSWORD|PASSWD|AUTH_KEY|ACCESS_KEY|CREDENTIAL|DATABASE_URL|CONNECTION_STRING|DSN)(?:$|_)/i

const SENSITIVE_SEGMENT_RE =
  /(?:^|[^a-z0-9_-])(?:[a-z0-9_-]*(?:dsn|token|secret|passw(?:or)?d|credential|connection[_-]?string|database[_-]?url)|[a-z0-9_-]*(?:api|auth|access|private|signing|secret|client|oauth|master|encryption)[_-]?key)\s*[=:]/i

const JWT_SEGMENT_RE = /^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/

/** Build URL-encoded, HTML-entity, and JSON-escaped variants of a secret string. */
function buildSecretVariants(value: string): string[] {
  const variants = new Set<string>([value])
  const encoded = encodeURIComponent(value)
  variants.add(encoded)
  variants.add(encoded.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()))
  variants.add(encodeURI(value))
  const htmlBase = value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
  variants.add(htmlBase.replace(/'/g, '&#39;'))
  variants.add(htmlBase.replace(/'/g, '&#x27;'))
  variants.add(htmlBase.replace(/'/g, '&apos;'))
  const jsonEscaped = JSON.stringify(value).slice(1, -1)
  variants.add(jsonEscaped)
  variants.add(
    jsonEscaped.replace(
      /[<>&'"/]/g,
      (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
    ),
  )
  return [...variants].filter((v) => v.length > 0).sort((a, b) => b.length - a.length)
}

/**
 * Collect secret-named environment variables (`>= 8` non-whitespace chars, excluding public
 * build variables) together with their encoded string and raw byte search variants.
 *
 * @param env - Environment variable map to inspect (defaults to `process.env`).
 * @returns Configured secrets ready for output scanning and redaction.
 */
export function collectConfiguredSecrets(env: SecretEnvMap = process.env): ConfiguredSecret[] {
  const secrets: ConfiguredSecret[] = []
  for (const [name, value] of Object.entries(env)) {
    if (
      typeof value !== 'string' ||
      value.length < 8 ||
      value.trim().length < 8 ||
      PUBLIC_ENV_NAMES.has(name) ||
      !SECRET_ENV_NAME_RE.test(name)
    ) {
      continue
    }
    const variants = buildSecretVariants(value)
    const seenBytes = new Set<string>()
    const byteVariants: Buffer[] = []
    const pushBuf = (buf: Buffer): void => {
      if (buf.length === 0) return
      const key = buf.toString('hex')
      if (seenBytes.has(key)) return
      seenBytes.add(key)
      byteVariants.push(buf)
    }
    for (const variant of variants) {
      pushBuf(Buffer.from(variant, 'utf8'))
      pushBuf(Buffer.from(variant, 'latin1'))
    }
    pushBuf(Buffer.from(value, 'utf16le'))
    secrets.push({ name, value, variants, byteVariants })
  }
  return secrets
}

/** Decode a URI component without throwing on malformed percent sequences. */
export function safeDecodeUri(input: string): string {
  try {
    return decodeURIComponent(input)
  } catch (_error) {
    return input
  }
}

/** Decode runs of `%HH` sequences as UTF-8 bytes without failing on trailing malformed bytes. */
function decodeValidPercentSequences(input: string): string {
  return input.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
    const bytes: number[] = []
    for (let i = 0; i < run.length; i += 3) {
      bytes.push(Number.parseInt(run.slice(i + 1, i + 3), 16))
    }
    return Buffer.from(bytes).toString('utf8')
  })
}

/** Remove ASCII C0 control characters and DEL so control-char splitting cannot evade detection. */
function stripAsciiControls(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) continue
    out += value[i]!
  }
  return out
}

/** Normalize HTML entities, percent-encoding, and stripped ASCII controls for secret matching. */
function normalizeForSecretMatch(input: string): string {
  // Strip ASCII control chars (such as tab/CR/LF decoded from &#9;/&#X09;/&Tab; or %09 and
  // ignored by WHATWG URL parsers) BOTH before and after percent-decoding so HTML-entity-split
  // percent sequences like `%74estpa&#9;ss%C3%A9` recover the exact UTF-8 secret.
  const htmlNormalized = stripAsciiControls(decodeHtmlEntities(input))
  return stripAsciiControls(decodeValidPercentSequences(decodeHtmlEntities(htmlNormalized)))
}

/** Decode JavaScript and JSON escape sequences (`\xNN`, `\uNNNN`, `\u{N}`, simple escapes). */
function decodeJsAndJsonEscapes(text: string): string {
  return text.replace(
    /\\(?:x([0-9a-fA-F]{2})|u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|(["'\\/nrt]))/g,
    (match, hex2?: string, braceHex?: string, hex4?: string, simple?: string) => {
      if (hex2) return String.fromCharCode(Number.parseInt(hex2, 16))
      if (braceHex) {
        const cp = Number.parseInt(braceHex, 16)
        if (cp >= 0 && cp <= 0x10ffff) {
          try {
            return String.fromCodePoint(cp)
          } catch (_error) {
            return match
          }
        }
        return match
      }
      if (hex4) return String.fromCharCode(Number.parseInt(hex4, 16))
      if (simple === 'n') return '\n'
      if (simple === 'r') return '\r'
      if (simple === 't') return '\t'
      return simple ?? match
    },
  )
}

/**
 * Redact known secret token patterns and configured environment secret variants from any message.
 *
 * @param message - Diagnostic text to redact.
 * @param secrets - Configured secrets from {@link collectConfiguredSecrets}.
 * @returns Redacted diagnostic message.
 */
export function redactSecrets(message: string, secrets: readonly ConfiguredSecret[]): string {
  let out = message
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0
    out = out.replace(pattern, '[REDACTED]')
  }
  for (const secret of secrets) {
    for (const variant of secret.variants) {
      if (out.includes(variant)) out = out.split(variant).join('[REDACTED]')
    }
  }
  return out
}

/**
 * Redact path segments that contain configured secrets, token patterns, JWTs, or `key=value`
 * credential syntax before printing a path in diagnostics.
 *
 * @param rawPath - Slash-separated relative or absolute path string.
 * @param secrets - Configured secrets from {@link collectConfiguredSecrets}.
 * @returns Safe path string with sensitive segments replaced by `[REDACTED]`.
 */
export function sanitizePathForError(
  rawPath: string,
  secrets: readonly ConfiguredSecret[],
): string {
  const sanitized = rawPath
    .split('/')
    .map((segment) => {
      if (!segment) return segment
      const decoded = decodeValidPercentSequences(segment)
      const normalized = normalizeForSecretMatch(segment)
      const matchesSecret =
        secrets.some(
          (s) =>
            decoded.includes(s.value) ||
            normalized.includes(s.value) ||
            s.variants.some((v) => segment.includes(v)),
        ) ||
        SECRET_PATTERNS.some((p) => {
          p.lastIndex = 0
          if (p.test(decoded)) return true
          p.lastIndex = 0
          return p.test(normalized)
        }) ||
        SENSITIVE_SEGMENT_RE.test(decoded) ||
        SENSITIVE_SEGMENT_RE.test(normalized) ||
        JWT_SEGMENT_RE.test(decoded) ||
        JWT_SEGMENT_RE.test(normalized)
      return matchesSecret ? '[REDACTED]' : segment
    })
    .join('/')
  return redactSecrets(sanitized, secrets)
}

/** Determine whether a URL fragment contains secret values, sensitive `key=value` pairs, or JWTs. */
function hasSensitiveFragment(rawFragment: string, secrets: readonly ConfiguredSecret[]): boolean {
  const decoded = decodeValidPercentSequences(rawFragment)
  const normalized = normalizeForSecretMatch(rawFragment)
  const views = [rawFragment, decoded, normalized]
  if (
    secrets.some(
      (s) =>
        views.some((view) => view.includes(s.value)) ||
        s.variants.some((v) => rawFragment.includes(v)),
    )
  ) {
    return true
  }
  for (const pattern of SECRET_PATTERNS) {
    for (const view of views) {
      pattern.lastIndex = 0
      if (pattern.test(view)) return true
    }
  }
  if (views.some((view) => SENSITIVE_SEGMENT_RE.test(view))) {
    return true
  }
  if (views.some((view) => JWT_SEGMENT_RE.test(view))) {
    return true
  }
  if (views.some((view) => /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/.test(view))) {
    return true
  }
  return false
}

/** Redact an entire fragment when sensitive, or sanitize its path segments otherwise. */
function sanitizeFragmentForError(
  rawFragment: string,
  secrets: readonly ConfiguredSecret[],
  resolvedFragment?: string,
): string {
  if (!rawFragment && !resolvedFragment) return ''
  if (
    (rawFragment && hasSensitiveFragment(rawFragment, secrets)) ||
    (resolvedFragment && hasSensitiveFragment(resolvedFragment, secrets))
  ) {
    return '[REDACTED]'
  }
  return sanitizePathForError(rawFragment || resolvedFragment || '', secrets)
}

/**
 * Sanitize a URL for error messages by stripping query strings, masking embedded userinfo
 * credentials, redacting sensitive path segments, and redacting sensitive fragments.
 *
 * @param rawUrl - Raw URL attribute value from HTML or configuration.
 * @param secrets - Configured secrets from {@link collectConfiguredSecrets}.
 * @param options - Fragment inclusion and pre-parsed URL hints.
 * @returns Diagnostic-safe URL string.
 */
export function sanitizeUrlForError(
  rawUrl: string,
  secrets: readonly ConfiguredSecret[],
  options: SanitizeUrlOptions = {},
): string {
  const hashIdx = rawUrl.indexOf('#')
  const rawBeforeHash = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl
  const rawFragment = hashIdx >= 0 ? rawUrl.slice(hashIdx + 1) : undefined
  const resolvedFragment = options.resolvedUrl?.hash ? options.resolvedUrl.hash.slice(1) : undefined
  if (rawUrl.startsWith('#')) {
    return `#${sanitizeFragmentForError(rawUrl.slice(1), secrets, resolvedFragment)}`
  }
  // When WHATWG URL parsed embedded credentials (including triple+ leading slashes like
  // `https:///user:pass@host/...`, backslashes, tabs, or whitespace in userinfo), rebuild the
  // display URL from the parsed origin/path with credentials strictly replaced by `[REDACTED]`.
  let withoutQuery: string
  if (options.resolvedUrl && (options.resolvedUrl.username || options.resolvedUrl.password)) {
    withoutQuery = `${options.resolvedUrl.protocol}//[REDACTED]@${options.resolvedUrl.host}${options.resolvedUrl.pathname}`
  } else {
    withoutQuery = (rawBeforeHash.split('?', 1)[0] ?? '').replace(
      /^((?:[a-zA-Z][a-zA-Z0-9+.-]*:)?[\\/]{2,})[^/?#\\]+@/,
      '$1[REDACTED]@',
    )
    // Secondary defense: if raw URL still parses with credentials (for example control chars or
    // exotic syntax), never let parsed credentials survive into diagnostics.
    try {
      const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(withoutQuery)
        ? withoutQuery
        : withoutQuery.startsWith('//') || withoutQuery.startsWith('\\\\')
          ? `https:${withoutQuery}`
          : null
      if (candidate) {
        const parsed = new URL(candidate)
        if (parsed.username || parsed.password) {
          withoutQuery = `${parsed.protocol}//[REDACTED]@${parsed.host}${parsed.pathname}`
        }
      }
    } catch (_error) {
      // Non-URL relative path: regex redaction above already applies.
    }
  }
  const safeBase = sanitizePathForError(withoutQuery, secrets)
  if (!options.includeFragment || (rawFragment === undefined && !resolvedFragment)) {
    return safeBase
  }
  if (!rawFragment && !resolvedFragment) return safeBase
  const safeFragment = sanitizeFragmentForError(rawFragment ?? '', secrets, resolvedFragment)
  return `${safeBase}#${safeFragment}`
}

/**
 * Scan a relative output path for secret patterns or configured secret values (including encoded
 * and escaped variants) and throw a redacted error if detected.
 *
 * @param relPath - Relative output path under the publish root.
 * @param secrets - Configured secrets from {@link collectConfiguredSecrets}.
 */
export function scanPathForSecrets(relPath: string, secrets: readonly ConfiguredSecret[]): void {
  const safePath = sanitizePathForError(relPath, secrets)
  const decodedViews: string[] = []
  if (relPath.includes('%')) decodedViews.push(decodeValidPercentSequences(relPath))
  if (relPath.includes('&')) decodedViews.push(decodeHtmlEntities(relPath))
  if (relPath.includes('%') || relPath.includes('&')) {
    decodedViews.push(normalizeForSecretMatch(relPath))
  }
  if (relPath.includes('\\')) decodedViews.push(decodeJsAndJsonEscapes(relPath))
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0
    if (
      pattern.test(relPath) ||
      decodedViews.some((view) => {
        pattern.lastIndex = 0
        return pattern.test(view)
      })
    ) {
      throw new Error(
        redactSecrets(`Possible secret leaked into static output path: ${safePath}`, secrets),
      )
    }
  }
  for (const secret of secrets) {
    if (
      secret.variants.some((variant) => relPath.includes(variant)) ||
      decodedViews.some((view) => view.includes(secret.value))
    ) {
      throw new Error(
        redactSecrets(
          `Configured secret env var ${secret.name} leaked into static output path: ${safePath}`,
          secrets,
        ),
      )
    }
  }
}

/**
 * Scan decoded text for secret patterns or configured secrets across raw, HTML-entity, percent,
 * control-normalized, and JS/JSON-escaped views, throwing a redacted error if found.
 *
 * @param text - File text content to inspect.
 * @param relPath - Relative output path for diagnostics.
 * @param secrets - Configured secrets from {@link collectConfiguredSecrets}.
 */
export function scanTextForSecrets(
  text: string,
  relPath: string,
  secrets: readonly ConfiguredSecret[],
): void {
  const safePath = sanitizePathForError(relPath, secrets)
  const decodedViews: string[] = []
  if (text.includes('&')) {
    decodedViews.push(decodeHtmlEntities(text))
    decodedViews.push(decodeHtmlEntities(text, { inAttribute: true }))
  }
  if (text.includes('%')) decodedViews.push(decodeValidPercentSequences(text))
  if (text.includes('%') || text.includes('&')) {
    decodedViews.push(normalizeForSecretMatch(text))
  }
  if (text.includes('\\')) decodedViews.push(decodeJsAndJsonEscapes(text))
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0
    if (
      pattern.test(text) ||
      decodedViews.some((view) => {
        pattern.lastIndex = 0
        return pattern.test(view)
      })
    ) {
      throw new Error(
        redactSecrets(`Possible secret leaked into static output: ${safePath}`, secrets),
      )
    }
  }
  if (secrets.length === 0) return
  for (const secret of secrets) {
    if (
      secret.variants.some((variant) => text.includes(variant)) ||
      decodedViews.some((view) => view.includes(secret.value))
    ) {
      throw new Error(
        redactSecrets(
          `Configured secret env var ${secret.name} leaked into static output: ${safePath}`,
          secrets,
        ),
      )
    }
  }
}

/**
 * Scan raw file bytes (including binary extensions and UTF-16LE / Latin-1 / UTF-8 encodings) for
 * secret leakage, returning the UTF-8 text representation when clean.
 *
 * @param buf - Raw file bytes read from staged output.
 * @param relPath - Relative output path for diagnostics.
 * @param secrets - Configured secrets from {@link collectConfiguredSecrets}.
 * @returns UTF-8 decoded text of `buf`.
 */
export function scanBufferForSecrets(
  buf: Buffer,
  relPath: string,
  secrets: readonly ConfiguredSecret[],
): string {
  const safePath = sanitizePathForError(relPath, secrets)
  for (const secret of secrets) {
    if (secret.byteVariants.some((needle) => buf.includes(needle))) {
      throw new Error(
        redactSecrets(
          `Configured secret env var ${secret.name} leaked into static output: ${safePath}`,
          secrets,
        ),
      )
    }
  }
  const utf8Text = buf.toString('utf8')
  scanTextForSecrets(utf8Text, relPath, secrets)
  const latin1Text = buf.toString('latin1')
  if (latin1Text !== utf8Text) {
    scanTextForSecrets(latin1Text, relPath, secrets)
  }
  return utf8Text
}
