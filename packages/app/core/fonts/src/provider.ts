/**
 * Font bond accessor and DOM injection logic.
 *
 * Font bond packages (e.g. `@molecule/app-fonts-arimo`) export a
 * `FontDefinition`, which is passed to `setFont()` to register the font
 * and inject the necessary CSS into the document head.
 *
 * @module
 */

import { bond, get as bondGet, isBonded, unbondAll } from '@molecule/app-bond'

import type { FontConfig, FontDefinition, FontRole, SetFontOptions } from './types.js'
import { buildFontFamily, systemMono, systemSans, systemSerif } from './utilities.js'

const BOND_TYPE = 'font'

/** Tracked per-document adopted stylesheets owned by `setFont()`, keyed by role. */
const adoptedSheetsByDoc = new WeakMap<object, Map<FontRole, CSSStyleSheet>>()

/** Tracked per-document `FontFace` instances owned by `setFont()`, keyed by role. */
const fontFacesByDoc = new WeakMap<object, Map<FontRole, FontFace[]>>()

/**
 * Builds the CSS text (`@font-face` declarations plus optional `utilityCss`) for
 * a local {@link FontDefinition}.
 *
 * @param font - A font definition with `source.type === 'local'` and `source.faces`.
 * @param basePath - Optional public base path forwarded to {@link resolveFontBasePath}.
 * @returns The generated CSS rules, or an empty string when no local faces exist.
 */
export function buildLocalFontCss(font: FontDefinition, basePath?: string): string {
  if (font.source.type !== 'local' || !font.source.faces) return ''
  const base = resolveFontBasePath(basePath)
  const css = font.source.faces
    .map((face) => {
      const format = face.format ? ` format('${face.format}')` : ''
      const unicodeRange = face.unicodeRange ? `\n  unicode-range: ${face.unicodeRange};` : ''
      return `@font-face {
  font-family: '${font.family}';
  src: url('${resolveFontFaceUrl(face.file, base)}')${format};
  font-weight: ${face.weight};
  font-style: ${face.style ?? 'normal'};
  font-display: swap;${unicodeRange}
}`
    })
    .join('\n')
  return font.utilityCss ? `${css}\n${font.utilityCss}` : css
}

/** Returns the document's adopted stylesheets as a plain array, or null when unsupported. */
function getAdoptedSheetList(doc: Document): CSSStyleSheet[] | null {
  const sheets = (doc as { adoptedStyleSheets?: unknown }).adoptedStyleSheets
  if (!sheets || typeof sheets !== 'object') return null
  if (Array.isArray(sheets)) return sheets as CSSStyleSheet[]
  if (Symbol.iterator in sheets) return [...(sheets as Iterable<CSSStyleSheet>)]
  return null
}

/** Removes any previously adopted constructable stylesheet registered for a font role. */
function removeRoleAdoptedSheet(doc: Document, role: FontRole): void {
  const docMap = adoptedSheetsByDoc.get(doc)
  const prev = docMap?.get(role)
  if (!prev) return
  docMap?.delete(role)
  const current = getAdoptedSheetList(doc)
  if (!current) return
  try {
    doc.adoptedStyleSheets = current.filter((sheet) => sheet !== prev)
  } catch (_error) {
    // Ignore read-only adoptedStyleSheets in partial test DOMs.
  }
}

/** Removes any previously registered FontFace instances for a font role. */
function removeRoleFontFaces(doc: Document, role: FontRole): void {
  const docMap = fontFacesByDoc.get(doc)
  const prevFaces = docMap?.get(role)
  if (!prevFaces) return
  docMap?.delete(role)
  const fontSet = (doc as { fonts?: { delete?: (face: FontFace) => boolean } }).fonts
  if (!fontSet || typeof fontSet.delete !== 'function') return
  for (const face of prevFaces) {
    try {
      fontSet.delete(face)
    } catch (_error) {
      // Ignore deletion errors on non-standard FontFaceSet implementations.
    }
  }
}

/** Clears adopted sheets, FontFace entries, and legacy style elements for a font role. */
function removeRoleDomArtifacts(doc: Document, role: FontRole): void {
  removeRoleAdoptedSheet(doc, role)
  removeRoleFontFaces(doc, role)
  const staleStyle = doc.getElementById?.(`mol-font-${role}`)
  if (staleStyle) staleStyle.remove()
}

/** Applies local font CSS through constructable adoptedStyleSheets without inline style tags. */
function applyLocalFontViaAdoptedSheet(doc: Document, role: FontRole, css: string): boolean {
  if (
    typeof CSSStyleSheet !== 'function' ||
    typeof CSSStyleSheet.prototype?.replaceSync !== 'function'
  ) {
    return false
  }
  const current = getAdoptedSheetList(doc)
  if (!current) return false
  try {
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(css)
    let docMap = adoptedSheetsByDoc.get(doc)
    if (!docMap) {
      docMap = new Map()
      adoptedSheetsByDoc.set(doc, docMap)
    }
    const prev = docMap.get(role)
    doc.adoptedStyleSheets = [...current.filter((item) => item !== prev), sheet]
    docMap.set(role, sheet)
    return true
  } catch (_error) {
    return false
  }
}

/** Loads local font faces through the browser FontFace API when no extra utility CSS is needed. */
function applyLocalFontViaFontFaceApi(doc: Document, font: FontDefinition, base: string): boolean {
  // FontFace API loads `@font-face` entries without inline styles, but cannot express
  // extra CSS rules such as icon-font utility classes.
  if (font.utilityCss || font.source.type !== 'local' || !font.source.faces) return false
  if (typeof FontFace !== 'function') return false
  const fontSet = (doc as { fonts?: { add?: (face: FontFace) => unknown } }).fonts
  if (!fontSet || typeof fontSet.add !== 'function') return false
  try {
    const added: FontFace[] = []
    for (const face of font.source.faces) {
      const format = face.format ? ` format('${face.format}')` : ''
      const source = `url('${resolveFontFaceUrl(face.file, base)}')${format}`
      const descriptors: FontFaceDescriptors = {
        weight: String(face.weight),
        style: face.style ?? 'normal',
        display: 'swap',
        ...(face.unicodeRange ? { unicodeRange: face.unicodeRange } : {}),
      }
      const instance = new FontFace(font.family, source, descriptors)
      fontSet.add(instance)
      added.push(instance)
    }
    let docMap = fontFacesByDoc.get(doc)
    if (!docMap) {
      docMap = new Map()
      fontFacesByDoc.set(doc, docMap)
    }
    docMap.set(font.role, added)
    return true
  } catch (_error) {
    return false
  }
}

/** Resolves a CSP nonce from explicit options, a csp-nonce meta tag, or an existing style tag. */
function resolveDocumentCspNonce(doc: Document, explicitNonce?: string): string | undefined {
  const explicit = explicitNonce?.trim()
  if (explicit) return explicit
  if (typeof doc.querySelector !== 'function') return undefined
  const metaNonce =
    doc.querySelector('meta[name="csp-nonce"]')?.getAttribute?.('content')?.trim() ||
    doc.querySelector('meta[property="csp-nonce"]')?.getAttribute?.('content')?.trim()
  if (metaNonce) return metaNonce
  const styleNonce = doc.querySelector('style[nonce]')?.getAttribute?.('nonce')?.trim()
  return styleNonce || undefined
}

/**
 * Resolves the public base path local font files are served under, always
 * with a leading and a trailing slash (`/`, `/blog/`).
 *
 * Order: the explicit `basePath` → the document's `<base href>` → Vite's
 * `import.meta.env.BASE_URL` (the `base` option, present in Vite-built and
 * Vite-served code) → `/`. A site served from a sub-path (`base: '/blog/'`)
 * has its `public/fonts/` at `/blog/fonts/`, so a root-absolute `/fonts/…`
 * 404s there and the fallback stack renders instead.
 *
 * @param basePath - An explicit base, e.g. `import.meta.env.BASE_URL` or `/blog`.
 * @returns The normalized base path.
 */
export function resolveFontBasePath(basePath?: string): string {
  let base = basePath?.trim()
  if (!base && typeof document !== 'undefined') {
    const baseHref = document.querySelector('base[href]')?.getAttribute('href')
    if (baseHref) {
      try {
        base = new URL(baseHref, document.baseURI || 'http://localhost/').pathname
      } catch (_error) {
        // Not a URL the parser accepts: use the attribute as the path.
        base = baseHref
      }
    }
  }
  if (!base) {
    const env = (import.meta as ImportMeta & { env?: { BASE_URL?: unknown } }).env
    if (typeof env?.BASE_URL === 'string') {
      base = env.BASE_URL
    }
  }
  if (!base || base === '.' || base === './') return '/'
  if (!base.startsWith('/')) base = `/${base}`
  if (!base.endsWith('/')) base = `${base}/`
  return base
}

/** A `faces[].file` that already names its own final location. */
const ABSOLUTE_FACE_FILE = /^(?:[a-z][a-z0-9+.-]*:|\/\/|\/)/i

/**
 * Whether a local face's `file` is already a final URL, so `setFont()` must use
 * it as-is instead of resolving it under `<basePath>fonts/`.
 *
 * True for a root-absolute path (`/assets/ionicons-1a2b.woff`), a full URL
 * (`https:`, `http:`, `//host/…`) or an inline `data:` URL. Those are exactly
 * the shapes a bundler emits for `import woff from '…woff?url'`.
 *
 * @param file - The face's `file` field.
 * @returns `true` when the value is already a URL.
 */
export function isAbsoluteFontFileUrl(file: string): boolean {
  return ABSOLUTE_FACE_FILE.test(file)
}

/**
 * Resolves a local face's `file` to the URL its `@font-face` loads from.
 *
 * An already-final URL is returned unchanged (including a Vite asset URL that
 * already carries the configured `base`). A plain filename is served from
 * `<basePath>fonts/<file>`.
 *
 * @param file - The face's `file` field.
 * @param basePath - Public base path from {@link resolveFontBasePath} (default `/`).
 * @returns The URL to put in `src: url(…)`.
 */
export function resolveFontFaceUrl(file: string, basePath = '/'): string {
  if (isAbsoluteFontFileUrl(file)) return file
  const base = basePath.endsWith('/') ? basePath : `${basePath}/`
  return `${base}fonts/${file}`
}

/**
 * Registers a font definition for a specific role (`sans`, `serif`, `mono`, or `icon`).
 *
 * Bonds the font via the named provider system, sets the `--mol-font-{role}`
 * CSS variable, and loads local fonts in a strict-CSP-compatible way:
 * Constructable Stylesheets (`document.adoptedStyleSheets`) first (zero inline
 * `<style>` tags under strict `style-src 'self'`), then the CSS Font Loading
 * API (`FontFace` + `document.fonts`) when no `utilityCss` is needed, and
 * finally a `<style id="mol-font-{role}">` fallback (with optional CSP nonce)
 * in environments without those APIs.
 *
 * Call `setFont()` once per distinct role (for example, `sans`, `serif`, and
 * `mono`) to register multiple font families side-by-side without clobbering
 * each other or writing duplicate `@font-face` rules in CSS. Calling `setFont()`
 * again for the same role replaces that role's font and stylesheet idempotently.
 *
 * @param font - The font definition including family, role, and source configuration.
 * @param options - `basePath`: the public base the app is served under (pass
 *   `import.meta.env.BASE_URL` in a Vite app); local faces load from
 *   `<basePath>fonts/<file>`. `nonce`: optional CSP nonce used only if the
 *   runtime falls back to an inline `<style>` tag.
 */
export function setFont(font: FontDefinition, options: SetFontOptions = {}): void {
  bond(BOND_TYPE, font.role, font)

  if (typeof document !== 'undefined') {
    // Apply CSS variable
    document.documentElement.style.setProperty(`--mol-font-${font.role}`, buildFontFamily(font))

    const styleId = `mol-font-${font.role}`
    if (font.source.type !== 'local' || !font.source.faces) {
      removeRoleDomArtifacts(document, font.role)
    }

    if (font.source.type === 'system') return

    // CDN fonts: inject <link> tags without duplicating preconnects or stylesheets
    if (font.source.url) {
      const existing = document.querySelector(`link[href="${font.source.url}"]`)
      if (!existing) {
        for (const origin of font.source.preconnect ?? []) {
          if (document.querySelector(`link[rel="preconnect"][href="${origin}"]`)) continue
          const pc = document.createElement('link')
          pc.rel = 'preconnect'
          pc.href = origin
          if (origin.includes('gstatic')) pc.crossOrigin = ''
          document.head.appendChild(pc)
        }

        const link = document.createElement('link')
        link.rel = 'stylesheet'
        link.href = font.source.url
        document.head.appendChild(link)
      }
    }

    // Local fonts: load `@font-face` (+ optional icon utility CSS) without violating strict CSP.
    if (font.source.type === 'local' && font.source.faces) {
      removeRoleDomArtifacts(document, font.role)

      const base = resolveFontBasePath(options.basePath)
      const fullCss = buildLocalFontCss(font, base)

      if (applyLocalFontViaAdoptedSheet(document, font.role, fullCss)) {
        return
      }
      if (applyLocalFontViaFontFaceApi(document, font, base)) {
        return
      }

      // Fallback for legacy environments or minimal DOM mocks without adoptedStyleSheets/FontFace.
      const styleEl = document.createElement('style')
      styleEl.id = styleId
      const nonce = resolveDocumentCspNonce(document, options.nonce)
      if (nonce) {
        styleEl.nonce = nonce
        styleEl.setAttribute?.('nonce', nonce)
      }
      styleEl.textContent = fullCss
      document.head.appendChild(styleEl)
    }
  }
}

/**
 * Retrieves the font definition bonded for a specific role.
 *
 * @param role - The font role (`'sans'`, `'serif'`, or `'mono'`).
 * @returns The bonded font definition, or `undefined` if none is set.
 */
export function getFont(role: FontRole): FontDefinition | undefined {
  return bondGet<FontDefinition>(BOND_TYPE, role)
}

/**
 * Checks whether a font has been bonded for a specific role.
 *
 * @param role - The font role to check.
 * @returns `true` if a font is bonded for the given role.
 */
export function hasFont(role: FontRole): boolean {
  return isBonded(BOND_TYPE, role)
}

/**
 * Returns the complete font configuration for all three roles.
 * Falls back to system font stacks for any role not explicitly set.
 *
 * @returns The resolved font config with `sans`, `serif`, and `mono` definitions.
 */
export function getFontConfig(): FontConfig {
  return {
    sans: bondGet<FontDefinition>(BOND_TYPE, 'sans') ?? systemSans,
    serif: bondGet<FontDefinition>(BOND_TYPE, 'serif') ?? systemSerif,
    mono: bondGet<FontDefinition>(BOND_TYPE, 'mono') ?? systemMono,
  }
}

/**
 * Checks whether any font role has been explicitly configured.
 *
 * @returns `true` if at least one font role is bonded.
 */
export function hasFontConfig(): boolean {
  return isBonded(BOND_TYPE, 'sans') || isBonded(BOND_TYPE, 'serif') || isBonded(BOND_TYPE, 'mono')
}

/**
 * Removes all bonded font definitions and clears any stylesheets or `FontFace`
 * instances registered by `setFont()` on the current document. Primarily used
 * in tests.
 */
export function resetFonts(): void {
  unbondAll(BOND_TYPE)
  if (typeof document !== 'undefined') {
    for (const role of ['sans', 'serif', 'mono', 'icon'] as const) {
      removeRoleAdoptedSheet(document, role)
      removeRoleFontFaces(document, role)
    }
  }
}
