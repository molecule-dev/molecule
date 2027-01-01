import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

import semver from 'semver'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { FontDefinition } from '../index.js'
import {
  buildFontFamily,
  buildLocalFontCss,
  getFont,
  getFontConfig,
  hasFont,
  hasFontConfig,
  isAbsoluteFontFileUrl,
  resetFonts,
  resolveFontBasePath,
  resolveFontFaceUrl,
  setFont,
  systemMono,
  systemSans,
  systemSerif,
} from '../index.js'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const arimoFont: FontDefinition = {
  family: 'Arimo',
  role: 'sans',
  fallbacks: ['system-ui', '-apple-system', 'sans-serif'],
  source: {
    type: 'google',
    url: 'https://fonts.googleapis.com/css2?family=Arimo:ital,wght@0,400..700;1,400..700&display=swap',
    preconnect: ['https://fonts.googleapis.com', 'https://fonts.gstatic.com'],
  },
}

const jetbrainsFont: FontDefinition = {
  family: 'JetBrains Mono',
  role: 'mono',
  fallbacks: ['SFMono-Regular', 'Menlo', 'monospace'],
  source: {
    type: 'google',
    url: 'https://fonts.googleapis.com/css2?family=JetBrains+Mono:ital,wght@0,100..800;1,100..800&display=swap',
    preconnect: ['https://fonts.googleapis.com', 'https://fonts.gstatic.com'],
  },
}

const localFont: FontDefinition = {
  family: 'Arimo',
  role: 'sans',
  fallbacks: ['system-ui', '-apple-system', 'sans-serif'],
  source: {
    type: 'local',
    faces: [
      { file: 'Arimo-Regular.ttf', weight: 400 },
      { file: 'Arimo-Bold.ttf', weight: 700 },
      { file: 'Arimo-VariableFont_wght.ttf', weight: '100 1000', variable: true },
    ],
  },
}

const assetFont: FontDefinition = {
  family: 'Arimo',
  role: 'sans',
  fallbacks: ['sans-serif'],
  source: {
    type: 'local',
    faces: [
      // What `import ttf from '…Arimo-Regular.ttf?url'` yields in a built app.
      { file: '/blog/assets/Arimo-Regular-1a2b3c.ttf', weight: 400 },
      { file: 'Arimo-Bold.ttf', weight: 700 },
    ],
  },
}

const systemFont: FontDefinition = {
  family: 'system-ui',
  role: 'sans',
  fallbacks: ['-apple-system', 'sans-serif'],
  source: { type: 'system' },
}

const iconFont: FontDefinition = {
  family: 'Material Symbols Outlined',
  role: 'icon',
  fallbacks: [],
  source: {
    type: 'local',
    faces: [{ file: 'MaterialSymbolsOutlined.woff2', weight: '100 700', variable: true }],
  },
  utilityCss:
    ".material-symbols-outlined { font-family: 'Material Symbols Outlined'; font-weight: normal; font-style: normal; line-height: 1; }",
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

/** The manifest fields the font bond packages' peer-range checks read. */
interface FontBondManifest {
  name: string
  peerDependencies: Record<string, string>
  devDependencies: Record<string, string>
}

describe('packaged local font compatibility', () => {
  // A package-relative asset URL needs the final-URL behavior released in
  // app-fonts 1.2.0. Earlier cores prepend `fonts/` to that complete URL.
  // Walk the actual font packages so an existing or new bond cannot silently
  // admit an older core even when the monorepo's current core makes tests pass.
  const fontsRoot = new URL('../../../../bonds/fonts/', import.meta.url)
  const manifests = readdirSync(fontsRoot)
    .filter((name) => existsSync(new URL(`${name}/fonts/`, fontsRoot)))
    .sort()
    .map((name): FontBondManifest =>
      JSON.parse(readFileSync(new URL(`${name}/package.json`, fontsRoot), 'utf8')),
    )

  it.each(manifests)('$name excludes cores that corrupt final asset URLs', (manifest) => {
    const range = manifest.peerDependencies['@molecule/app-fonts']
    expect(semver.satisfies('1.1.0', range)).toBe(false)
    // An invalid range would already have failed the satisfies checks above;
    // this narrows minVersion's real `SemVer | null` before the comparison.
    const minAdmitted = semver.minVersion(range)
    if (minAdmitted === null) throw new Error(`peer range "${range}" has no minimum version`)
    expect(semver.gte(minAdmitted, '1.2.0')).toBe(true)
    // The range admits the release it starts at. A bond may need a newer core than 1.2.0 (the
    // Material Symbols bond reads `glyphs` and `nativeFiles`, from 1.4.0), so the floor is not
    // pinned to 1.2.0 itself.
    expect(semver.satisfies(minAdmitted, range)).toBe(true)
    expect(semver.satisfies(manifest.devDependencies['@molecule/app-fonts'], range)).toBe(true)
  })
})

describe('resolveFontBasePath', () => {
  it('normalizes explicit bases to leading + trailing slash', () => {
    expect(resolveFontBasePath('/blog/')).toBe('/blog/')
    expect(resolveFontBasePath('/blog')).toBe('/blog/')
    expect(resolveFontBasePath('blog')).toBe('/blog/')
    expect(resolveFontBasePath('/')).toBe('/')
  })

  it('treats empty, "." and "./" as the root', () => {
    expect(resolveFontBasePath('')).toBe('/')
    expect(resolveFontBasePath('.')).toBe('/')
    expect(resolveFontBasePath('./')).toBe('/')
    expect(resolveFontBasePath(undefined)).toBe('/')
  })
})

describe('font face URLs', () => {
  it('treats root-absolute, protocol-relative, scheme and data files as final URLs', () => {
    for (const file of [
      '/assets/ionicons-1a2b3c.woff',
      '//cdn.example.com/x.woff',
      'http://localhost:3000/x.woff',
      'https://example.com/x.woff',
      'data:font/woff2;base64,d09GMgABAAAAAA==',
    ]) {
      expect(isAbsoluteFontFileUrl(file)).toBe(true)
    }
  })

  it('treats a plain package font filename as relative', () => {
    expect(isAbsoluteFontFileUrl('ionicons.woff')).toBe(false)
    expect(isAbsoluteFontFileUrl('Inter-VariableFont_opsz,wght.ttf')).toBe(false)
  })

  it('uses an absolute face URL as-is, ignoring the base path', () => {
    // A bundler asset URL already carries the app's base (`/blog/assets/…`), so
    // prefixing `<basePath>fonts/` again would point at nothing.
    expect(resolveFontFaceUrl('/blog/assets/ionicons-1a2b.woff', '/blog/')).toBe(
      '/blog/assets/ionicons-1a2b.woff',
    )
    expect(resolveFontFaceUrl('https://example.com/x.woff', '/blog/')).toBe(
      'https://example.com/x.woff',
    )
    expect(resolveFontFaceUrl('data:font/woff2;base64,AAAA', '/blog/')).toBe(
      'data:font/woff2;base64,AAAA',
    )
  })

  it('resolves a plain filename under <basePath>fonts/', () => {
    expect(resolveFontFaceUrl('ionicons.woff', '/')).toBe('/fonts/ionicons.woff')
    expect(resolveFontFaceUrl('ionicons.woff', '/blog/')).toBe('/blog/fonts/ionicons.woff')
    expect(resolveFontFaceUrl('ionicons.woff', '/blog')).toBe('/blog/fonts/ionicons.woff')
  })
})

describe('@molecule/app-fonts', () => {
  beforeEach(() => {
    resetFonts()
  })

  // -------------------------------------------------------------------------
  // buildFontFamily
  // -------------------------------------------------------------------------

  describe('buildFontFamily', () => {
    it('should build a CSS font-family string for a simple name', () => {
      expect(buildFontFamily(arimoFont)).toBe('Arimo, system-ui, -apple-system, sans-serif')
    })

    it('should quote font names with spaces', () => {
      expect(buildFontFamily(jetbrainsFont)).toBe(
        "'JetBrains Mono', SFMono-Regular, Menlo, monospace",
      )
    })

    it('should handle system fonts', () => {
      expect(buildFontFamily(systemSans)).toBe(
        'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
      )
    })

    it('should handle serif system fonts', () => {
      expect(buildFontFamily(systemSerif)).toBe('Georgia, "Times New Roman", Times, serif')
    })

    it('should handle monospace system fonts', () => {
      expect(buildFontFamily(systemMono)).toContain('SFMono-Regular')
      expect(buildFontFamily(systemMono)).toContain('monospace')
    })
  })

  // -------------------------------------------------------------------------
  // System font defaults
  // -------------------------------------------------------------------------

  describe('system font defaults', () => {
    it('should define sans-serif system font', () => {
      expect(systemSans.family).toBe('system-ui')
      expect(systemSans.role).toBe('sans')
      expect(systemSans.source.type).toBe('system')
    })

    it('should define serif system font', () => {
      expect(systemSerif.family).toBe('Georgia')
      expect(systemSerif.role).toBe('serif')
      expect(systemSerif.source.type).toBe('system')
    })

    it('should define monospace system font', () => {
      expect(systemMono.family).toBe('SFMono-Regular')
      expect(systemMono.role).toBe('mono')
      expect(systemMono.source.type).toBe('system')
    })
  })

  // -------------------------------------------------------------------------
  // Provider: setFont / getFont / hasFont
  // -------------------------------------------------------------------------

  describe('setFont / getFont / hasFont', () => {
    it('should return undefined for unset role', () => {
      expect(getFont('sans')).toBeUndefined()
      expect(hasFont('sans')).toBe(false)
    })

    it('should set and get a font by role', () => {
      setFont(arimoFont)
      expect(getFont('sans')).toBe(arimoFont)
      expect(hasFont('sans')).toBe(true)
    })

    it('should set fonts for different roles independently', () => {
      setFont(arimoFont)
      setFont(jetbrainsFont)
      expect(getFont('sans')).toBe(arimoFont)
      expect(getFont('mono')).toBe(jetbrainsFont)
      expect(getFont('serif')).toBeUndefined()
    })

    it('should overwrite a font for the same role', () => {
      setFont(arimoFont)
      setFont(systemFont) // also role: 'sans'
      expect(getFont('sans')).toBe(systemFont)
    })
  })

  // -------------------------------------------------------------------------
  // Provider: getFontConfig / hasFontConfig
  // -------------------------------------------------------------------------

  describe('getFontConfig / hasFontConfig', () => {
    it('should return false when no fonts configured', () => {
      expect(hasFontConfig()).toBe(false)
    })

    it('should return true when any font is configured', () => {
      setFont(jetbrainsFont)
      expect(hasFontConfig()).toBe(true)
    })

    it('should fall back to system fonts for unset roles', () => {
      setFont(arimoFont)
      const config = getFontConfig()
      expect(config.sans).toBe(arimoFont)
      expect(config.serif).toBe(systemSerif)
      expect(config.mono).toBe(systemMono)
    })

    it('should return all configured fonts', () => {
      setFont(arimoFont)
      setFont(jetbrainsFont)
      const config = getFontConfig()
      expect(config.sans).toBe(arimoFont)
      expect(config.mono).toBe(jetbrainsFont)
      expect(config.serif).toBe(systemSerif)
    })
  })

  // -------------------------------------------------------------------------
  // Provider: resetFonts
  // -------------------------------------------------------------------------

  describe('resetFonts', () => {
    it('should clear all configured fonts', () => {
      setFont(arimoFont)
      setFont(jetbrainsFont)
      resetFonts()
      expect(hasFontConfig()).toBe(false)
      expect(getFont('sans')).toBeUndefined()
      expect(getFont('mono')).toBeUndefined()
    })
  })

  // -------------------------------------------------------------------------
  // CSS variable application
  // -------------------------------------------------------------------------

  describe('CSS variable application', () => {
    let mockSetProperty: ReturnType<typeof vi.fn>
    let mockAppendChild: ReturnType<typeof vi.fn>
    let mockQuerySelector: ReturnType<typeof vi.fn>

    beforeEach(() => {
      mockSetProperty = vi.fn()
      mockAppendChild = vi.fn()
      mockQuerySelector = vi.fn().mockReturnValue(null)

      vi.stubGlobal('document', {
        documentElement: {
          style: { setProperty: mockSetProperty },
        },
        head: { appendChild: mockAppendChild },
        querySelector: mockQuerySelector,
        getElementById: vi.fn().mockReturnValue(null),
        createElement: vi.fn().mockImplementation((tag: string) => {
          const el: Record<string, unknown> = { tagName: tag }
          return el
        }),
      })
    })

    afterEach(() => {
      vi.unstubAllGlobals()
    })

    it('should set CSS variable when setting a font', () => {
      setFont(arimoFont)
      expect(mockSetProperty).toHaveBeenCalledWith(
        '--mol-font-sans',
        'Arimo, system-ui, -apple-system, sans-serif',
      )
    })

    it('should set CSS variable for mono role', () => {
      setFont(jetbrainsFont)
      expect(mockSetProperty).toHaveBeenCalledWith(
        '--mol-font-mono',
        "'JetBrains Mono', SFMono-Regular, Menlo, monospace",
      )
    })

    it('should inject preconnect and stylesheet links for web fonts', () => {
      setFont(arimoFont)
      // preconnect (2) + stylesheet (1) = 3 appended elements
      expect(mockAppendChild).toHaveBeenCalledTimes(3)
    })

    it('should not inject links for system fonts', () => {
      setFont(systemFont)
      expect(mockSetProperty).toHaveBeenCalled()
      // Only the CSS variable, no link injection
      expect(mockAppendChild).not.toHaveBeenCalled()
    })

    it('should inject @font-face style element for local fonts', () => {
      setFont(localFont)
      expect(mockSetProperty).toHaveBeenCalledWith(
        '--mol-font-sans',
        'Arimo, system-ui, -apple-system, sans-serif',
      )
      // Local fonts inject a <style> element with @font-face declarations
      expect(mockAppendChild).toHaveBeenCalledTimes(1)
      const styleEl = mockAppendChild.mock.calls[0][0]
      expect(styleEl.tagName).toBe('style')
      expect(styleEl.id).toBe('mol-font-sans')
      expect(styleEl.textContent).toContain("font-family: 'Arimo'")
      expect(styleEl.textContent).toContain('Arimo-Regular.ttf')
      expect(styleEl.textContent).toContain('Arimo-Bold.ttf')
    })

    it('loads local faces from the root when no base path applies', () => {
      setFont(localFont)
      const styleEl = mockAppendChild.mock.calls[0][0]
      expect(styleEl.textContent).toContain("src: url('/fonts/Arimo-Regular.ttf')")
    })

    it('prefixes local faces with an explicit basePath (a site under a sub-path)', () => {
      setFont(localFont, { basePath: '/blog/' })
      const styleEl = mockAppendChild.mock.calls[0][0]
      expect(styleEl.textContent).toContain("src: url('/blog/fonts/Arimo-Regular.ttf')")
      expect(styleEl.textContent).toContain("src: url('/blog/fonts/Arimo-Bold.ttf')")
      expect(styleEl.textContent).not.toContain("url('/fonts/")
    })

    it('normalizes a basePath without slashes', () => {
      setFont(localFont, { basePath: 'blog' })
      const styleEl = mockAppendChild.mock.calls[0][0]
      expect(styleEl.textContent).toContain("src: url('/blog/fonts/Arimo-Regular.ttf')")
    })

    it('reads the base from the document <base href> when no basePath is given', () => {
      mockQuerySelector.mockImplementation((selector: string) =>
        selector === 'base[href]' ? { getAttribute: () => '/docs/' } : null,
      )
      setFont(localFont)
      const styleEl = mockAppendChild.mock.calls[0][0]
      expect(styleEl.textContent).toContain("src: url('/docs/fonts/Arimo-Regular.ttf')")
    })

    it('lets an explicit basePath win over the document <base href>', () => {
      mockQuerySelector.mockImplementation((selector: string) =>
        selector === 'base[href]' ? { getAttribute: () => '/docs/' } : null,
      )
      setFont(localFont, { basePath: '/blog' })
      const styleEl = mockAppendChild.mock.calls[0][0]
      expect(styleEl.textContent).toContain("src: url('/blog/fonts/Arimo-Regular.ttf')")
    })

    it('injects a bundler asset URL face as-is and still prefixes plain filenames', () => {
      setFont(assetFont, { basePath: '/blog/' })
      const styleEl = mockAppendChild.mock.calls[0][0]
      expect(styleEl.textContent).toContain("src: url('/blog/assets/Arimo-Regular-1a2b3c.ttf')")
      expect(styleEl.textContent).not.toContain("url('/blog/fonts//blog/assets/")
      // The plain filename beside it keeps the <basePath>fonts/ resolution.
      expect(styleEl.textContent).toContain("src: url('/blog/fonts/Arimo-Bold.ttf')")
    })

    it('renders explicit formats and character ranges on both rules of a variable face', () => {
      setFont(
        {
          ...localFont,
          source: {
            type: 'local',
            faces: [
              {
                file: 'Full.woff2',
                weight: '400 700',
                style: 'italic',
                variable: true,
                format: 'woff2',
                unicodeRange: 'U+0370-03FF, U+0400-04FF',
              },
              {
                file: '/assets/Latin',
                weight: '400 700',
                style: 'italic',
                variable: true,
                format: 'woff2',
                unicodeRange: 'U+0000-00FF',
              },
            ],
          },
        },
        { basePath: '/blog/' },
      )

      const { textContent } = mockAppendChild.mock.calls[0][0]
      const rules = textContent.match(/@font-face \{[^}]+\}/g)
      expect(rules).toHaveLength(2)
      expect(rules[0]).toContain("url('/blog/fonts/Full.woff2') format('woff2')")
      expect(rules[0]).toContain('unicode-range: U+0370-03FF, U+0400-04FF;')
      expect(rules[1]).toContain("url('/assets/Latin') format('woff2')")
      expect(rules[1]).toContain('unicode-range: U+0000-00FF;')
      for (const rule of rules) {
        expect(rule).toContain('font-weight: 400 700;')
        expect(rule).toContain('font-style: italic;')
      }
    })

    it('should inject @font-face plus the utility class for icon fonts', () => {
      setFont(iconFont)
      expect(mockAppendChild).toHaveBeenCalledTimes(1)
      const styleEl = mockAppendChild.mock.calls[0][0]
      expect(styleEl.tagName).toBe('style')
      expect(styleEl.id).toBe('mol-font-icon')
      // @font-face is local (never a Google <link>)…
      expect(styleEl.textContent).toContain("font-family: 'Material Symbols Outlined'")
      expect(styleEl.textContent).toContain('MaterialSymbolsOutlined.woff2')
      // …and the utility class the icons need is injected alongside it.
      expect(styleEl.textContent).toContain('.material-symbols-outlined {')
    })

    it('should not inject duplicate stylesheet links', () => {
      mockQuerySelector.mockReturnValue({ href: arimoFont.source.url })
      setFont(arimoFont)
      // CSS variable is set, but no links appended
      expect(mockSetProperty).toHaveBeenCalled()
      expect(mockAppendChild).not.toHaveBeenCalled()
    })

    it('registers multiple local font families across distinct roles without clobbering or duplicating style tags', () => {
      const stylesById = new Map<string, { id: string; textContent: string; remove: () => void }>()
      const headChildren: Array<{ id?: string; textContent?: string }> = []
      vi.stubGlobal('document', {
        documentElement: { style: { setProperty: mockSetProperty } },
        head: {
          appendChild: vi.fn((el: { id?: string; textContent?: string }) => {
            const entry = el as { id: string; textContent: string; remove: () => void }
            entry.remove = () => {
              stylesById.delete(entry.id)
              const idx = headChildren.indexOf(entry)
              if (idx >= 0) headChildren.splice(idx, 1)
            }
            if (entry.id) stylesById.set(entry.id, entry)
            headChildren.push(entry)
            return entry
          }),
        },
        querySelector: vi.fn().mockReturnValue(null),
        getElementById: vi.fn((id: string) => stylesById.get(id) ?? null),
        createElement: vi.fn((tag: string) => ({ tagName: tag })),
      })

      const localSerif: FontDefinition = {
        family: 'Newsreader',
        role: 'serif',
        fallbacks: ['Georgia', 'serif'],
        source: {
          type: 'local',
          faces: [{ file: 'Newsreader-VariableFont.woff2', weight: '200 800', format: 'woff2' }],
        },
      }
      const localMono: FontDefinition = {
        family: 'JetBrains Mono',
        role: 'mono',
        fallbacks: ['monospace'],
        source: {
          type: 'local',
          faces: [{ file: 'JetBrainsMono-Variable.woff2', weight: '100 800', format: 'woff2' }],
        },
      }

      setFont(localFont)
      setFont(localSerif)
      setFont(localMono)
      setFont(iconFont)
      // Re-registering the same role updates its single style element rather than duplicating it.
      setFont(localSerif)

      expect(getFont('sans')).toBe(localFont)
      expect(getFont('serif')).toBe(localSerif)
      expect(getFont('mono')).toBe(localMono)
      expect(getFont('icon')).toBe(iconFont)
      expect(headChildren).toHaveLength(4)
      expect(stylesById.get('mol-font-sans')?.textContent).toContain("font-family: 'Arimo'")
      expect(stylesById.get('mol-font-serif')?.textContent).toContain("font-family: 'Newsreader'")
      expect(stylesById.get('mol-font-mono')?.textContent).toContain(
        "font-family: 'JetBrains Mono'",
      )
      expect(stylesById.get('mol-font-icon')?.textContent).toContain(
        "font-family: 'Material Symbols Outlined'",
      )
      expect(mockSetProperty).toHaveBeenCalledWith(
        '--mol-font-sans',
        'Arimo, system-ui, -apple-system, sans-serif',
      )
      expect(mockSetProperty).toHaveBeenCalledWith('--mol-font-serif', 'Newsreader, Georgia, serif')
      expect(mockSetProperty).toHaveBeenCalledWith('--mol-font-mono', "'JetBrains Mono', monospace")
    })

    it('removes stale local @font-face style tag when switching a role to a system font', () => {
      const remove = vi.fn()
      const stylesById = new Map<string, { id: string; remove: () => void }>()
      vi.stubGlobal('document', {
        documentElement: { style: { setProperty: mockSetProperty } },
        head: {
          appendChild: vi.fn((el: { id?: string }) => {
            if (el.id) stylesById.set(el.id, { id: el.id, remove })
            return el
          }),
        },
        querySelector: vi.fn().mockReturnValue(null),
        getElementById: vi.fn((id: string) => stylesById.get(id) ?? null),
        createElement: vi.fn((tag: string) => ({ tagName: tag })),
      })

      setFont(localFont)
      expect(stylesById.has('mol-font-sans')).toBe(true)

      setFont(systemFont)
      expect(remove).toHaveBeenCalledTimes(1)
    })

    it('deduplicates shared preconnect links across multiple CDN font families', () => {
      const links: Array<{ rel?: string; href?: string }> = []
      vi.stubGlobal('document', {
        documentElement: { style: { setProperty: mockSetProperty } },
        head: {
          appendChild: vi.fn((el: { rel?: string; href?: string }) => {
            links.push(el)
            return el
          }),
        },
        querySelector: vi.fn((selector: string) => {
          const preconnectMatch = selector.match(/^link\[rel="preconnect"\]\[href="(.+)"\]$/)
          if (preconnectMatch) {
            return (
              links.find((l) => l.rel === 'preconnect' && l.href === preconnectMatch[1]) ?? null
            )
          }
          const hrefMatch = selector.match(/^link\[href="(.+)"\]$/)
          if (hrefMatch) {
            return links.find((l) => l.href === hrefMatch[1]) ?? null
          }
          return null
        }),
        getElementById: vi.fn().mockReturnValue(null),
        createElement: vi.fn((tag: string) => ({ tagName: tag })),
      })

      setFont(arimoFont)
      setFont(jetbrainsFont)

      const preconnects = links.filter((l) => l.rel === 'preconnect')
      const stylesheets = links.filter((l) => l.rel === 'stylesheet')
      expect(preconnects.map((l) => l.href)).toEqual([
        'https://fonts.googleapis.com',
        'https://fonts.gstatic.com',
      ])
      expect(stylesheets.map((l) => l.href)).toEqual([
        arimoFont.source.url,
        jetbrainsFont.source.url,
      ])
    })
  })

  // -------------------------------------------------------------------------
  // CSP-safe local font loading (Constructable Stylesheets, FontFace, nonce)
  // -------------------------------------------------------------------------

  describe('CSP-safe local font loading', () => {
    afterEach(() => {
      resetFonts()
      vi.unstubAllGlobals()
    })

    it('builds deterministic @font-face and utilityCss rules via buildLocalFontCss', () => {
      const css = buildLocalFontCss(localFont, '/booking/')
      expect(css).toContain("font-family: 'Arimo';")
      expect(css).toContain("src: url('/booking/fonts/Arimo-Regular.ttf');")
      expect(css).toContain("src: url('/booking/fonts/Arimo-Bold.ttf');")

      const iconCss = buildLocalFontCss(iconFont, '/')
      expect(iconCss).toContain("font-family: 'Material Symbols Outlined';")
      expect(iconCss).toContain('.material-symbols-outlined {')
      expect(buildLocalFontCss(systemFont)).toBe('')
    })

    it('registers local text and icon fonts via document.adoptedStyleSheets with zero inline <style> tags', () => {
      class FakeCSSStyleSheet {
        cssText = ''
        replaceSync(text: string): void {
          this.cssText = text
        }
      }
      const userSheet = new FakeCSSStyleSheet()
      userSheet.replaceSync('body { margin: 0; }')

      const setProperty = vi.fn()
      const appendChild = vi.fn()
      const createElement = vi.fn((tag: string) => ({ tagName: tag }))
      const fakeDoc = {
        documentElement: { style: { setProperty } },
        head: { appendChild },
        adoptedStyleSheets: [userSheet] as FakeCSSStyleSheet[],
        querySelector: vi.fn().mockReturnValue(null),
        getElementById: vi.fn().mockReturnValue(null),
        createElement,
      }
      vi.stubGlobal('CSSStyleSheet', FakeCSSStyleSheet)
      vi.stubGlobal('document', fakeDoc)

      setFont(localFont, { basePath: '/app/' })
      setFont(iconFont, { basePath: '/app/' })

      expect(appendChild).not.toHaveBeenCalled()
      expect(createElement).not.toHaveBeenCalled()
      expect(fakeDoc.adoptedStyleSheets).toHaveLength(3)
      expect(fakeDoc.adoptedStyleSheets[0]).toBe(userSheet)
      expect(fakeDoc.adoptedStyleSheets[1].cssText).toContain("url('/app/fonts/Arimo-Regular.ttf')")
      expect(fakeDoc.adoptedStyleSheets[2].cssText).toContain('.material-symbols-outlined {')

      // Replacing the same role updates its sheet idempotently without growing adoptedStyleSheets.
      setFont({ ...localFont, family: 'Inter' }, { basePath: '/app/' })
      expect(fakeDoc.adoptedStyleSheets).toHaveLength(3)
      expect(
        fakeDoc.adoptedStyleSheets.some((s) => s.cssText.includes("font-family: 'Inter'")),
      ).toBe(true)
      expect(
        fakeDoc.adoptedStyleSheets.some((s) => s.cssText.includes("font-family: 'Arimo'")),
      ).toBe(false)

      // Switching a role to system removes only that role's adopted sheet.
      setFont(systemFont)
      expect(fakeDoc.adoptedStyleSheets).toHaveLength(2)
      expect(fakeDoc.adoptedStyleSheets[0]).toBe(userSheet)
      expect(fakeDoc.adoptedStyleSheets[1].cssText).toContain('.material-symbols-outlined {')

      // resetFonts removes remaining owned sheets while preserving the user's stylesheet.
      resetFonts()
      expect(fakeDoc.adoptedStyleSheets).toEqual([userSheet])
    })

    it('falls back to FontFace + document.fonts when adoptedStyleSheets is unavailable for text fonts', () => {
      class FakeFontFace {
        constructor(
          public family: string,
          public source: string,
          public descriptors?: FontFaceDescriptors,
        ) {}
      }
      const addedFaces = new Set<FakeFontFace>()
      const appendChild = vi.fn()
      const fakeDoc = {
        documentElement: { style: { setProperty: vi.fn() } },
        head: { appendChild },
        fonts: {
          add: vi.fn((face: FakeFontFace) => addedFaces.add(face)),
          delete: vi.fn((face: FakeFontFace) => addedFaces.delete(face)),
        },
        querySelector: vi.fn().mockReturnValue(null),
        getElementById: vi.fn().mockReturnValue(null),
        createElement: vi.fn((tag: string) => ({ tagName: tag })),
      }
      vi.stubGlobal('CSSStyleSheet', undefined)
      vi.stubGlobal('FontFace', FakeFontFace)
      vi.stubGlobal('document', fakeDoc)

      setFont(localFont, { basePath: '/booking/' })
      expect(appendChild).not.toHaveBeenCalled()
      expect(addedFaces.size).toBe(3)
      const sources = [...addedFaces].map((f) => f.source)
      expect(sources).toContain("url('/booking/fonts/Arimo-Regular.ttf')")
      expect(sources).toContain("url('/booking/fonts/Arimo-Bold.ttf')")

      // Icon fonts carrying utilityCss still fall through to <style> when adoptedStyleSheets is absent.
      setFont(iconFont, { nonce: 'nonce-icon-1' })
      expect(appendChild).toHaveBeenCalledTimes(1)
      const iconStyle = appendChild.mock.calls[0][0] as { nonce?: string; textContent?: string }
      expect(iconStyle.nonce).toBe('nonce-icon-1')
      expect(iconStyle.textContent).toContain('.material-symbols-outlined {')

      // Switching local text role to system cleans up its registered FontFace entries.
      setFont(systemFont)
      expect(addedFaces.size).toBe(0)
    })

    it('propagates explicit or meta CSP nonce on legacy <style> fallback', () => {
      const appendChild = vi.fn()
      const attrs = new Map<string, string>()
      vi.stubGlobal('CSSStyleSheet', undefined)
      vi.stubGlobal('FontFace', undefined)
      vi.stubGlobal('document', {
        documentElement: { style: { setProperty: vi.fn() } },
        head: { appendChild },
        querySelector: vi.fn((selector: string) =>
          selector === 'meta[name="csp-nonce"]' ? { getAttribute: () => 'meta-nonce-xyz' } : null,
        ),
        getElementById: vi.fn().mockReturnValue(null),
        createElement: vi.fn((tag: string) => ({
          tagName: tag,
          setAttribute: (k: string, v: string) => attrs.set(k, v),
        })),
      })

      setFont(localFont)
      expect(appendChild).toHaveBeenCalledTimes(1)
      expect((appendChild.mock.calls[0][0] as { nonce?: string }).nonce).toBe('meta-nonce-xyz')
      expect(attrs.get('nonce')).toBe('meta-nonce-xyz')

      setFont(localFont, { nonce: 'explicit-nonce-123' })
      expect((appendChild.mock.calls[1][0] as { nonce?: string }).nonce).toBe('explicit-nonce-123')
      expect(attrs.get('nonce')).toBe('explicit-nonce-123')
    })

    it('loads real local woff2 + icon utilityCss in headless Chromium under strict style-src self CSP with zero violations', async () => {
      const req = createRequire(import.meta.url)
      let pw: {
        chromium: {
          launch: (opts: { headless: boolean }) => Promise<{
            newPage: () => Promise<{
              goto: (url: string) => Promise<unknown>
              evaluate: <T>(fn: () => T | Promise<T>) => Promise<T>
              waitForTimeout: (ms: number) => Promise<void>
            }>
            close: () => Promise<void>
          }>
        }
      } | null = null
      for (const candidate of [
        resolve(
          import.meta.dirname,
          '../../../../../../../molecule-workspace/node_modules/playwright-core',
        ),
        resolve(import.meta.dirname, '../../../../../../node_modules/playwright-core'),
      ]) {
        try {
          pw = req(candidate)
          break
        } catch (_error) {
          // Try next local playwright-core candidate.
        }
      }
      if (!pw) return

      const fontFile = resolve(
        import.meta.dirname,
        '../../../../bonds/fonts/inter/fonts/Inter-Regular.woff2',
      )
      if (!existsSync(fontFile)) return
      const fontBytes = readFileSync(fontFile)
      const localBookingFont: FontDefinition = {
        family: 'BookingInter',
        role: 'sans',
        fallbacks: ['sans-serif'],
        source: {
          type: 'local',
          faces: [{ file: 'Inter-Regular.woff2', weight: 400, format: 'woff2' }],
        },
      }
      const localBookingIconFont: FontDefinition = {
        family: 'BookingIcons',
        role: 'icon',
        fallbacks: [],
        source: {
          type: 'local',
          faces: [{ file: 'Inter-Regular.woff2', weight: 400, format: 'woff2' }],
        },
        utilityCss:
          ".booking-icon { font-family: 'BookingIcons'; font-weight: 400; display: inline-block; }",
      }
      const sansCss = buildLocalFontCss(localBookingFont, '/')
      const iconCss = buildLocalFontCss(localBookingIconFont, '/')
      const strictCsp =
        "default-src 'self'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; " +
        "img-src 'self' data: https:; base-uri 'self'; form-action 'self'; object-src 'none'; frame-ancestors 'none'"

      let fontRequests = 0
      const server = createServer((request, response) => {
        if (request.url === '/fonts/Inter-Regular.woff2') {
          fontRequests += 1
          response.writeHead(200, { 'Content-Type': 'font/woff2' })
          response.end(fontBytes)
          return
        }
        if (request.url === '/boot.js') {
          response.writeHead(200, { 'Content-Type': 'application/javascript' })
          response.end(`
            window.__violations = [];
            document.addEventListener('securitypolicyviolation', (e) => {
              window.__violations.push({ directive: e.violatedDirective, blocked: e.blockedURI });
            });
            window.__applySafeFonts = async () => {
              const s1 = new CSSStyleSheet();
              s1.replaceSync(${JSON.stringify(sansCss)});
              const s2 = new CSSStyleSheet();
              s2.replaceSync(${JSON.stringify(iconCss)});
              document.adoptedStyleSheets = [...document.adoptedStyleSheets, s1, s2];
              document.documentElement.style.setProperty('--mol-font-sans', ${JSON.stringify(buildFontFamily(localBookingFont))});
              const loaded = await document.fonts.load('400 16px BookingInter');
              const iconEl = document.getElementById('icon-probe');
              return {
                loadedStatuses: loaded.map((f) => f.status),
                styleTagCount: document.querySelectorAll('style').length,
                cssVar: getComputedStyle(document.documentElement).getPropertyValue('--mol-font-sans').trim(),
                iconFontFamily: iconEl ? getComputedStyle(iconEl).fontFamily : '',
              };
            };
            window.__triggerInlineStyleControl = () => {
              const bad = document.createElement('style');
              bad.textContent = '.blocked { color: red; }';
              document.head.appendChild(bad);
            };
          `)
          return
        }
        response.writeHead(200, {
          'Content-Type': 'text/html',
          'Content-Security-Policy': strictCsp,
        })
        response.end(
          '<!doctype html><html><head><script src="/boot.js"></script></head><body><span id="icon-probe" class="booking-icon">A</span></body></html>',
        )
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
      const addr = server.address()
      const port = addr && typeof addr === 'object' ? addr.port : 0
      const browser = await pw.chromium.launch({ headless: true })
      try {
        const page = await browser.newPage()
        await page.goto(`http://127.0.0.1:${port}/`)
        const safeRes = await page.evaluate(() =>
          (
            window as unknown as {
              __applySafeFonts: () => Promise<{
                loadedStatuses: string[]
                styleTagCount: number
                cssVar: string
                iconFontFamily: string
              }>
            }
          ).__applySafeFonts(),
        )
        await page.waitForTimeout(80)
        const safeViolations = await page.evaluate(() =>
          (
            window as unknown as { __violations: Array<{ directive: string; blocked: string }> }
          ).__violations.slice(),
        )

        expect(safeRes.loadedStatuses).toEqual(['loaded'])
        expect(safeRes.styleTagCount).toBe(0)
        expect(safeRes.cssVar).toContain('BookingInter')
        expect(safeRes.iconFontFamily).toContain('BookingIcons')
        expect(fontRequests).toBeGreaterThanOrEqual(1)
        expect(safeViolations).toEqual([])

        // Negative control: inserting an inline <style> tag under the exact same strict CSP triggers a violation.
        await page.evaluate(() =>
          (
            window as unknown as { __triggerInlineStyleControl: () => void }
          ).__triggerInlineStyleControl(),
        )
        await page.waitForTimeout(80)
        const afterInline = await page.evaluate(() =>
          (
            window as unknown as { __violations: Array<{ directive: string; blocked: string }> }
          ).__violations.slice(),
        )
        expect(afterInline.length).toBeGreaterThanOrEqual(1)
        expect(afterInline[0]?.directive).toContain('style-src')
      } finally {
        await browser.close()
        server.close()
      }
    })
  })
})
