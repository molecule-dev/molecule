import { afterEach, describe, expect, it, vi } from 'vitest'

import { setModeMarker } from '@molecule/app-styling'

import {
  applyThemeModeToDocument,
  createCSSVariablesThemeProvider,
  darkTheme,
  generateThemesCSS,
  lightTheme,
} from '../index.js'
import type { ThemeStorageAdapter } from '../types.js'

interface StubElement {
  style: { setProperty: ReturnType<typeof vi.fn> }
  setAttribute: ReturnType<typeof vi.fn>
  classList: { toggle: ReturnType<typeof vi.fn> }
}

interface StubStyle {
  id: string
  nonce?: string
  textContent: string
  remove: ReturnType<typeof vi.fn>
}

interface StubDocument {
  documentElement: StubElement
  head: {
    children: StubStyle[]
    firstChild: StubStyle | null
    insertBefore: ReturnType<typeof vi.fn>
  }
  createElement: ReturnType<typeof vi.fn>
  getElementById: ReturnType<typeof vi.fn>
  querySelector?: ReturnType<typeof vi.fn>
  /** Last `<style>` element handed back from createElement (or the existing one). */
  styleEl: StubStyle | null
}

function makeDocumentStub(options?: {
  metaNonce?: string
  existingStyleNonce?: string
  onInsertBefore?: (el: StubStyle) => void
}): StubDocument {
  const children: StubStyle[] = []
  const doc: StubDocument = {
    documentElement: {
      style: { setProperty: vi.fn() },
      setAttribute: vi.fn(),
      classList: { toggle: vi.fn() },
    },
    head: {
      children,
      get firstChild() {
        return children[0] ?? null
      },
      insertBefore: vi.fn((el: StubStyle) => {
        options?.onInsertBefore?.(el)
        children.unshift(el)
        return el
      }),
    },
    createElement: vi.fn((_tag: string) => {
      const el: StubStyle = { id: '', textContent: '', remove: vi.fn() }
      doc.styleEl = el
      return el
    }),
    getElementById: vi.fn((id: string) => (doc.styleEl?.id === id ? doc.styleEl : null)),
    querySelector: vi.fn((selector: string) => {
      if (selector === 'meta[name="csp-nonce"]' && options?.metaNonce !== undefined) {
        return { getAttribute: (name: string) => (name === 'content' ? options.metaNonce : null) }
      }
      if (selector === 'style[nonce]' && options?.existingStyleNonce !== undefined) {
        return {
          nonce: options.existingStyleNonce,
          getAttribute: (name: string) => (name === 'nonce' ? options.existingStyleNonce : null),
        }
      }
      return null
    }),
    styleEl: null,
  }
  return doc
}

afterEach(() => {
  vi.unstubAllGlobals()
  setModeMarker(null)
})

describe('createCSSVariablesThemeProvider', () => {
  describe('factory + getTheme', () => {
    it('returns a provider implementing the ThemeProvider shape', () => {
      const provider = createCSSVariablesThemeProvider({
        themes: [lightTheme, darkTheme],
        defaultTheme: 'light',
        applyToDocument: false,
      })
      expect(typeof provider.getTheme).toBe('function')
      expect(typeof provider.setTheme).toBe('function')
      expect(typeof provider.toggleMode).toBe('function')
      expect(typeof provider.subscribe).toBe('function')
      expect(typeof provider.getThemes).toBe('function')
    })

    it('getTheme returns the defaultTheme when found by name', () => {
      const provider = createCSSVariablesThemeProvider({
        themes: [lightTheme, darkTheme],
        defaultTheme: 'dark',
        applyToDocument: false,
      })
      expect(provider.getTheme()).toBe(darkTheme)
    })

    it('getTheme falls back to themes[0] when defaultTheme not found', () => {
      const provider = createCSSVariablesThemeProvider({
        themes: [lightTheme, darkTheme],
        defaultTheme: 'nonexistent',
        applyToDocument: false,
      })
      expect(provider.getTheme()).toBe(lightTheme)
    })

    it('getThemes returns the supplied themes array', () => {
      const provider = createCSSVariablesThemeProvider({
        themes: [lightTheme, darkTheme],
        defaultTheme: 'light',
        applyToDocument: false,
      })
      // getThemes is optional in the ThemeProvider contract; this provider implements it.
      expect(provider.getThemes?.()).toEqual([lightTheme, darkTheme])
    })
  })

  describe('setTheme', () => {
    it('accepts a theme name (string)', () => {
      const provider = createCSSVariablesThemeProvider({
        themes: [lightTheme, darkTheme],
        defaultTheme: 'light',
        applyToDocument: false,
      })
      provider.setTheme('dark')
      expect(provider.getTheme()).toBe(darkTheme)
    })

    it('accepts a theme object directly', () => {
      const provider = createCSSVariablesThemeProvider({
        themes: [lightTheme, darkTheme],
        defaultTheme: 'light',
        applyToDocument: false,
      })
      provider.setTheme(darkTheme)
      expect(provider.getTheme()).toBe(darkTheme)
    })

    it('is a no-op when called with an unknown theme name', () => {
      const provider = createCSSVariablesThemeProvider({
        themes: [lightTheme, darkTheme],
        defaultTheme: 'light',
        applyToDocument: false,
      })
      provider.setTheme('does-not-exist')
      expect(provider.getTheme()).toBe(lightTheme)
    })
  })

  describe('toggleMode', () => {
    it('flips light → dark', () => {
      const provider = createCSSVariablesThemeProvider({
        themes: [lightTheme, darkTheme],
        defaultTheme: 'light',
        applyToDocument: false,
      })
      provider.toggleMode()
      expect(provider.getTheme()).toBe(darkTheme)
    })

    it('flips dark → light', () => {
      const provider = createCSSVariablesThemeProvider({
        themes: [lightTheme, darkTheme],
        defaultTheme: 'dark',
        applyToDocument: false,
      })
      provider.toggleMode()
      expect(provider.getTheme()).toBe(lightTheme)
    })

    it('is a no-op when no theme of the other mode exists', () => {
      // Only light themes — toggling should not change anything.
      const provider = createCSSVariablesThemeProvider({
        themes: [lightTheme],
        defaultTheme: 'light',
        applyToDocument: false,
      })
      provider.toggleMode()
      expect(provider.getTheme()).toBe(lightTheme)
    })
  })

  describe('subscribe', () => {
    it('fires the callback on setTheme', () => {
      const provider = createCSSVariablesThemeProvider({
        themes: [lightTheme, darkTheme],
        defaultTheme: 'light',
        applyToDocument: false,
      })
      const cb = vi.fn()
      provider.subscribe(cb)
      provider.setTheme('dark')
      expect(cb).toHaveBeenCalledTimes(1)
      expect(cb).toHaveBeenCalledWith(darkTheme)
    })

    it('does not fire the callback when setTheme is a no-op', () => {
      const provider = createCSSVariablesThemeProvider({
        themes: [lightTheme, darkTheme],
        defaultTheme: 'light',
        applyToDocument: false,
      })
      const cb = vi.fn()
      provider.subscribe(cb)
      provider.setTheme('unknown')
      expect(cb).not.toHaveBeenCalled()
    })

    it('returns an unsubscribe function that stops further callbacks', () => {
      const provider = createCSSVariablesThemeProvider({
        themes: [lightTheme, darkTheme],
        defaultTheme: 'light',
        applyToDocument: false,
      })
      const cb = vi.fn()
      const unsubscribe = provider.subscribe(cb)
      provider.setTheme('dark')
      unsubscribe()
      provider.setTheme('light')
      expect(cb).toHaveBeenCalledTimes(1)
    })

    it('supports multiple independent subscribers', () => {
      const provider = createCSSVariablesThemeProvider({
        themes: [lightTheme, darkTheme],
        defaultTheme: 'light',
        applyToDocument: false,
      })
      const a = vi.fn()
      const b = vi.fn()
      provider.subscribe(a)
      provider.subscribe(b)
      provider.setTheme('dark')
      expect(a).toHaveBeenCalledTimes(1)
      expect(b).toHaveBeenCalledTimes(1)
    })
  })

  describe('persistence via supplied storage adapter', () => {
    function makeStorage(
      initial: Record<string, string> = {},
    ): ThemeStorageAdapter & { state: Record<string, string> } {
      const state = { ...initial }
      return {
        getItem: vi.fn((k: string) => state[k] ?? null),
        setItem: vi.fn((k: string, v: string) => {
          state[k] = v
        }),
        state,
      }
    }

    it('persistKey + storage: writes the new theme name on setTheme', () => {
      const storage = makeStorage()
      const provider = createCSSVariablesThemeProvider({
        themes: [lightTheme, darkTheme],
        defaultTheme: 'light',
        applyToDocument: false,
        persistKey: 'mol-theme',
        storage,
      })
      provider.setTheme('dark')
      expect(storage.setItem).toHaveBeenCalledWith('mol-theme', 'dark')
    })

    it('persistKey + storage: restores from storage on init', () => {
      const storage = makeStorage({ 'mol-theme': 'dark' })
      const provider = createCSSVariablesThemeProvider({
        themes: [lightTheme, darkTheme],
        defaultTheme: 'light',
        applyToDocument: false,
        persistKey: 'mol-theme',
        storage,
      })
      expect(provider.getTheme()).toBe(darkTheme)
    })

    it('persistKey + storage: invalid stored value falls back to defaultTheme', () => {
      const storage = makeStorage({ 'mol-theme': 'unknown-theme' })
      const provider = createCSSVariablesThemeProvider({
        themes: [lightTheme, darkTheme],
        defaultTheme: 'light',
        applyToDocument: false,
        persistKey: 'mol-theme',
        storage,
      })
      expect(provider.getTheme()).toBe(lightTheme)
    })

    it('no persistKey: setItem is never called', () => {
      const storage = makeStorage()
      const provider = createCSSVariablesThemeProvider({
        themes: [lightTheme, darkTheme],
        defaultTheme: 'light',
        applyToDocument: false,
        storage,
      })
      provider.setTheme('dark')
      expect(storage.setItem).not.toHaveBeenCalled()
    })
  })

  describe('persistence via globalThis.localStorage fallback', () => {
    it('keeps theme state usable when browser storage access is blocked', () => {
      const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        get() {
          throw new Error('Storage blocked')
        },
      })

      try {
        const createTheme = () =>
          createCSSVariablesThemeProvider({
            themes: [lightTheme, darkTheme],
            defaultTheme: 'light',
            applyToDocument: false,
            persistKey: 'mol-theme',
          })
        expect(createTheme).not.toThrow()
        const theme = createTheme()
        theme.toggleMode()
        expect(theme.getTheme().name).toBe('dark')
      } finally {
        if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor)
        else Reflect.deleteProperty(globalThis, 'localStorage')
      }
    })

    it('uses globalThis.localStorage when persistKey is set but no storage adapter is supplied', () => {
      const localStorageStub = {
        getItem: vi.fn().mockReturnValue(null),
        setItem: vi.fn(),
      }
      vi.stubGlobal('localStorage', localStorageStub)

      const provider = createCSSVariablesThemeProvider({
        themes: [lightTheme, darkTheme],
        defaultTheme: 'light',
        applyToDocument: false,
        persistKey: 'mol-theme',
      })
      provider.setTheme('dark')
      expect(localStorageStub.setItem).toHaveBeenCalledWith('mol-theme', 'dark')
    })

    it('partial localStorage shim (missing setItem) is rejected: no setItem calls', () => {
      const partial = {
        getItem: vi.fn().mockReturnValue(null),
        // setItem deliberately absent
      }
      vi.stubGlobal('localStorage', partial)

      const provider = createCSSVariablesThemeProvider({
        themes: [lightTheme, darkTheme],
        defaultTheme: 'light',
        applyToDocument: false,
        persistKey: 'mol-theme',
      })
      // Should not throw; just silently skip persistence.
      provider.setTheme('dark')
      expect(provider.getTheme()).toBe(darkTheme)
    })
  })

  describe('DOM application (applyToDocument=true)', () => {
    it('injects a <style> element with every theme token category', () => {
      const docStub = makeDocumentStub()
      vi.stubGlobal('document', docStub)

      createCSSVariablesThemeProvider({
        themes: [lightTheme, darkTheme],
        defaultTheme: 'light',
        applyToDocument: true,
      })

      expect(docStub.createElement).toHaveBeenCalledWith('style')
      expect(docStub.styleEl?.id).toBe('mol-theme-vars')
      const css = docStub.styleEl?.textContent ?? ''
      // At least one of each token category present in the injected stylesheet.
      expect(css).toMatch(/--mol-color-/)
      expect(css).toMatch(/--mol-spacing-/)
      expect(css).toMatch(/--mol-radius-/)
      expect(css).toMatch(/--mol-shadow-/)
      expect(css).toMatch(/--mol-font-/)
      expect(css).toMatch(/--mol-text-/)
      expect(css).toMatch(/--mol-leading-/)
      expect(css).toMatch(/--mol-z-/)
    })

    it('uses zero-specificity :where() selectors so per-app theme.css wins', () => {
      const docStub = makeDocumentStub()
      vi.stubGlobal('document', docStub)

      createCSSVariablesThemeProvider({
        themes: [lightTheme, darkTheme],
        defaultTheme: 'light',
        applyToDocument: true,
      })

      const css = docStub.styleEl?.textContent ?? ''
      // Baseline rule for :root and a rule per mode, all wrapped in :where().
      expect(css).toMatch(/:where\(:root\)/)
      expect(css).toMatch(/:where\(\[data-mol-mode="dark"\]\)/)
      expect(css).toMatch(/:where\(\[data-mol-mode="light"\]\)/)
      // No raw (specificity-bearing) selector escapes the :where() wrapper.
      const stripped = css.replace(/:where\([^)]+\)/g, '')
      expect(stripped).not.toMatch(/\[data-mol-mode/)
      expect(stripped).not.toMatch(/:root/)
    })

    it('sets data-{prefix}-theme + data-{prefix}-mode attributes', () => {
      const docStub = makeDocumentStub()
      vi.stubGlobal('document', docStub)

      createCSSVariablesThemeProvider({
        themes: [lightTheme, darkTheme],
        defaultTheme: 'dark',
        applyToDocument: true,
      })

      expect(docStub.documentElement.setAttribute).toHaveBeenCalledWith('data-mol-theme', 'dark')
      expect(docStub.documentElement.setAttribute).toHaveBeenCalledWith('data-mol-mode', 'dark')
    })

    it('honours custom prefix in CSS var names and data-attrs', () => {
      const docStub = makeDocumentStub()
      vi.stubGlobal('document', docStub)

      createCSSVariablesThemeProvider({
        themes: [lightTheme],
        defaultTheme: 'light',
        applyToDocument: true,
        prefix: 'acme',
      })

      expect(docStub.styleEl?.id).toBe('acme-theme-vars')
      const css = docStub.styleEl?.textContent ?? ''
      expect(css).toMatch(/--acme-color-/)
      expect(css).toMatch(/:where\(\[data-acme-mode="light"\]\)/)
      expect(docStub.documentElement.setAttribute).toHaveBeenCalledWith('data-acme-theme', 'light')
    })

    it('converts camelCase color keys to kebab-case CSS var names', () => {
      const docStub = makeDocumentStub()
      vi.stubGlobal('document', docStub)

      createCSSVariablesThemeProvider({
        themes: [lightTheme],
        defaultTheme: 'light',
        applyToDocument: true,
      })

      const css = docStub.styleEl?.textContent ?? ''
      // backgroundSecondary should land as --mol-color-background-secondary
      expect(css).toMatch(/--mol-color-background-secondary:/)
    })

    it('applyToDocument=false skips all DOM writes', () => {
      const docStub = makeDocumentStub()
      vi.stubGlobal('document', docStub)

      createCSSVariablesThemeProvider({
        themes: [lightTheme, darkTheme],
        defaultTheme: 'light',
        applyToDocument: false,
      })

      expect(docStub.createElement).not.toHaveBeenCalled()
      expect(docStub.documentElement.setAttribute).not.toHaveBeenCalled()
    })

    it('re-uses the same <style> element on setTheme (does not stack)', () => {
      const docStub = makeDocumentStub()
      vi.stubGlobal('document', docStub)

      const provider = createCSSVariablesThemeProvider({
        themes: [lightTheme, darkTheme],
        defaultTheme: 'light',
        applyToDocument: true,
      })

      expect(docStub.createElement).toHaveBeenCalledTimes(1)
      provider.setTheme('dark')
      // Same element re-used — getElementById returned it on the 2nd apply.
      expect(docStub.createElement).toHaveBeenCalledTimes(1)
      // data-mol-mode should now be 'dark'
      expect(docStub.documentElement.setAttribute).toHaveBeenCalledWith('data-mol-mode', 'dark')
    })

    it('tells the styling the mode on every apply, and names no class of its own', () => {
      const docStub = makeDocumentStub()
      vi.stubGlobal('document', docStub)
      // What a Tailwind bond registers: it marks the mode with a class of the styling library.
      const marker = vi.fn()
      setModeMarker(marker)

      const provider = createCSSVariablesThemeProvider({
        themes: [lightTheme, darkTheme],
        defaultTheme: 'light',
        applyToDocument: true,
      })
      provider.setTheme('dark')
      provider.setTheme('light')

      expect(marker.mock.calls).toEqual([
        [docStub.documentElement, 'light'],
        [docStub.documentElement, 'dark'],
        [docStub.documentElement, 'light'],
      ])
      expect(docStub.documentElement.classList.toggle).not.toHaveBeenCalled()
    })

    it('skips DOM apply when document is undefined (SSR)', () => {
      // document is not stubbed → applyToDocument is true → guard returns early
      // No errors should fire.
      expect(() =>
        createCSSVariablesThemeProvider({
          themes: [lightTheme, darkTheme],
          defaultTheme: 'light',
          applyToDocument: true,
        }),
      ).not.toThrow()
    })
  })
})

describe('systemDefault + getServerTheme', () => {
  const matchMediaPreferring = (dark: boolean) =>
    vi.fn((query: string) => ({ matches: dark && query.includes('dark') }))

  it('starts on the theme whose mode matches the OS preference when nothing is persisted', () => {
    vi.stubGlobal('document', makeDocumentStub())
    vi.stubGlobal('matchMedia', matchMediaPreferring(true))
    const provider = createCSSVariablesThemeProvider({
      themes: [lightTheme, darkTheme],
      defaultTheme: 'light',
      systemDefault: true,
    })
    expect(provider.getTheme().name).toBe('dark')
  })

  it('stays on defaultTheme when the OS prefers light, and when systemDefault is off', () => {
    vi.stubGlobal('document', makeDocumentStub())
    vi.stubGlobal('matchMedia', matchMediaPreferring(false))
    expect(
      createCSSVariablesThemeProvider({
        themes: [lightTheme, darkTheme],
        defaultTheme: 'light',
        systemDefault: true,
      }).getTheme().name,
    ).toBe('light')
    vi.stubGlobal('matchMedia', matchMediaPreferring(true))
    expect(
      createCSSVariablesThemeProvider({
        themes: [lightTheme, darkTheme],
        defaultTheme: 'light',
      }).getTheme().name,
    ).toBe('light')
  })

  it('a persisted choice wins over the OS preference', () => {
    vi.stubGlobal('document', makeDocumentStub())
    vi.stubGlobal('matchMedia', matchMediaPreferring(true))
    const provider = createCSSVariablesThemeProvider({
      themes: [lightTheme, darkTheme],
      defaultTheme: 'light',
      systemDefault: true,
      persistKey: 'k',
      storage: { getItem: () => 'light', setItem: () => {} },
    })
    expect(provider.getTheme().name).toBe('light')
  })

  it('getServerTheme is defaultTheme whatever the browser restored or prefers', () => {
    vi.stubGlobal('document', makeDocumentStub())
    vi.stubGlobal('matchMedia', matchMediaPreferring(true))
    const provider = createCSSVariablesThemeProvider({
      themes: [lightTheme, darkTheme],
      defaultTheme: 'light',
      systemDefault: true,
      persistKey: 'k',
      storage: { getItem: () => 'dark', setItem: () => {} },
    })
    expect(provider.getTheme().name).toBe('dark')
    expect(provider.getServerTheme?.().name).toBe('light')
  })

  it('without a window (a server or build-time render) the theme is defaultTheme', () => {
    vi.stubGlobal('document', makeDocumentStub())
    vi.stubGlobal('matchMedia', undefined)
    const provider = createCSSVariablesThemeProvider({
      themes: [lightTheme, darkTheme],
      defaultTheme: 'light',
      systemDefault: true,
    })
    expect(provider.getTheme().name).toBe('light')
    expect(provider.getServerTheme?.().name).toBe('light')
  })

  it('follows live OS color-scheme changes until the user pins an explicit choice', () => {
    vi.stubGlobal('document', makeDocumentStub())
    let onChange: ((event: { matches: boolean }) => void) | undefined
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({
        matches: false,
        addEventListener: vi.fn((event: string, cb: (e: { matches: boolean }) => void) => {
          if (event === 'change') onChange = cb
        }),
      })),
    )
    const setItem = vi.fn()
    const provider = createCSSVariablesThemeProvider({
      themes: [lightTheme, darkTheme],
      defaultTheme: 'light',
      systemDefault: true,
      persistKey: 'k',
      storage: { getItem: () => null, setItem },
    })
    const cb = vi.fn()
    provider.subscribe(cb)
    expect(provider.getTheme().name).toBe('light')

    onChange?.({ matches: true })
    expect(provider.getTheme().name).toBe('dark')
    expect(cb).toHaveBeenCalledWith(darkTheme)
    expect(setItem).not.toHaveBeenCalled()

    // Once the user pins a choice, further OS changes do not override it.
    provider.setTheme('light')
    expect(setItem).toHaveBeenCalledWith('k', 'light')
    onChange?.({ matches: true })
    expect(provider.getTheme().name).toBe('light')
  })
})

describe('strict CSP safety and lazy default provider', () => {
  it('dynamic import of the module causes zero DOM mutations, storage reads, or matchMedia subscriptions', async () => {
    const docStub = makeDocumentStub()
    const storageStub = { getItem: vi.fn().mockReturnValue(null), setItem: vi.fn() }
    const matchMediaStub = vi.fn(() => ({ matches: true, addEventListener: vi.fn() }))
    vi.stubGlobal('document', docStub)
    vi.stubGlobal('localStorage', storageStub)
    vi.stubGlobal('matchMedia', matchMediaStub)

    vi.resetModules()
    const mod = await import('../index.js')

    expect(docStub.head.children.length).toBe(0)
    expect(docStub.createElement).not.toHaveBeenCalled()
    expect(docStub.head.insertBefore).not.toHaveBeenCalled()
    expect(docStub.documentElement.setAttribute).not.toHaveBeenCalled()
    expect(storageStub.getItem).not.toHaveBeenCalled()
    expect(matchMediaStub).not.toHaveBeenCalled()

    // Reading getServerTheme() and getThemes() stays completely side-effect-free.
    expect(mod.provider.getServerTheme?.().name).toBe('light')
    expect(mod.provider.getThemes?.().map((t) => t.name)).toEqual(['light', 'dark'])
    expect(docStub.head.children.length).toBe(0)
    expect(docStub.createElement).not.toHaveBeenCalled()
    expect(docStub.documentElement.setAttribute).not.toHaveBeenCalled()

    // First active consumption initializes the default provider once.
    expect(mod.provider.getTheme().name).toBe('light')
    expect(docStub.head.children.length).toBe(1)
    mod.provider.toggleMode()
    expect(mod.provider.getTheme().name).toBe('dark')
    expect(docStub.head.children.length).toBe(1)
    expect(docStub.documentElement.setAttribute).toHaveBeenCalledWith('data-mol-mode', 'dark')
  })

  it('applyToDocument=false performs zero DOM mutations across init, setTheme, toggleMode, and OS changes', () => {
    const docStub = makeDocumentStub()
    let onChange: ((event: { matches: boolean }) => void) | undefined
    vi.stubGlobal('document', docStub)
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({
        matches: false,
        addEventListener: vi.fn((event: string, cb: (e: { matches: boolean }) => void) => {
          if (event === 'change') onChange = cb
        }),
      })),
    )
    const marker = vi.fn()
    setModeMarker(marker)

    const p = createCSSVariablesThemeProvider({
      themes: [lightTheme, darkTheme],
      defaultTheme: 'light',
      applyToDocument: false,
      systemDefault: true,
    })

    onChange?.({ matches: true })
    expect(p.getTheme().name).toBe('dark')
    p.toggleMode()
    expect(p.getTheme().name).toBe('light')
    p.setTheme('dark')
    expect(p.getTheme().name).toBe('dark')

    expect(docStub.head.children.length).toBe(0)
    expect(docStub.createElement).not.toHaveBeenCalled()
    expect(docStub.head.insertBefore).not.toHaveBeenCalled()
    expect(docStub.documentElement.setAttribute).not.toHaveBeenCalled()
    expect(docStub.documentElement.classList.toggle).not.toHaveBeenCalled()
    expect(marker).not.toHaveBeenCalled()
  })

  it('strategy="external" toggles data-mol-theme, data-mol-mode, and .dark class with zero <style> tags injected', () => {
    const docStub = makeDocumentStub()
    vi.stubGlobal('document', docStub)
    // Simulates the Tailwind styling bond mode marker toggling `.dark` on <html>.
    setModeMarker((el, mode) => {
      el.classList.toggle('dark', mode === 'dark')
    })

    const p = createCSSVariablesThemeProvider({
      themes: [lightTheme, darkTheme],
      defaultTheme: 'light',
      strategy: 'external',
    })

    expect(docStub.head.children.length).toBe(0)
    expect(docStub.createElement).not.toHaveBeenCalled()
    expect(docStub.head.insertBefore).not.toHaveBeenCalled()
    expect(docStub.documentElement.setAttribute).toHaveBeenCalledWith('data-mol-theme', 'light')
    expect(docStub.documentElement.setAttribute).toHaveBeenCalledWith('data-mol-mode', 'light')
    expect(docStub.documentElement.classList.toggle).toHaveBeenCalledWith('dark', false)

    p.toggleMode()
    expect(docStub.head.children.length).toBe(0)
    expect(docStub.createElement).not.toHaveBeenCalled()
    expect(docStub.documentElement.setAttribute).toHaveBeenCalledWith('data-mol-theme', 'dark')
    expect(docStub.documentElement.setAttribute).toHaveBeenCalledWith('data-mol-mode', 'dark')
    expect(docStub.documentElement.classList.toggle).toHaveBeenCalledWith('dark', true)

    p.setTheme('light')
    expect(docStub.head.children.length).toBe(0)
    expect(docStub.documentElement.setAttribute).toHaveBeenLastCalledWith('data-mol-mode', 'light')
    expect(docStub.documentElement.classList.toggle).toHaveBeenLastCalledWith('dark', false)
  })

  it('applyStyleSheet=false selects external mode with zero <style> tags injected', () => {
    const docStub = makeDocumentStub()
    vi.stubGlobal('document', docStub)

    const p = createCSSVariablesThemeProvider({
      themes: [lightTheme, darkTheme],
      defaultTheme: 'light',
      applyStyleSheet: false,
    })

    p.toggleMode()
    expect(docStub.head.children.length).toBe(0)
    expect(docStub.createElement).not.toHaveBeenCalled()
    expect(docStub.documentElement.setAttribute).toHaveBeenCalledWith('data-mol-mode', 'dark')
  })

  it('strategy="nonce" assigns style.nonce and CSS text strictly before inserting into <head>', () => {
    let nonceAtInsert: string | undefined
    let cssAtInsert = ''
    const docStub = makeDocumentStub({
      onInsertBefore: (el) => {
        nonceAtInsert = el.nonce
        cssAtInsert = el.textContent
      },
    })
    vi.stubGlobal('document', docStub)

    createCSSVariablesThemeProvider({
      themes: [lightTheme, darkTheme],
      defaultTheme: 'light',
      strategy: 'nonce',
      nonce: 'server-nonce-abc123',
    })

    expect(docStub.head.insertBefore).toHaveBeenCalledTimes(1)
    expect(docStub.head.children.length).toBe(1)
    expect(nonceAtInsert).toBe('server-nonce-abc123')
    expect(cssAtInsert).toMatch(/:where\(:root\)/)
    expect(cssAtInsert).toMatch(/:where\(\[data-mol-mode="dark"\]\)/)
  })

  it('strategy="nonce" resolves nonce from <meta name="csp-nonce"> and existing style[nonce]', () => {
    let metaNonceAtInsert: string | undefined
    const metaDoc = makeDocumentStub({
      metaNonce: 'meta-nonce-xyz',
      onInsertBefore: (el) => {
        metaNonceAtInsert = el.nonce
      },
    })
    vi.stubGlobal('document', metaDoc)

    createCSSVariablesThemeProvider({
      themes: [lightTheme, darkTheme],
      defaultTheme: 'light',
      strategy: 'nonce',
    })
    expect(metaNonceAtInsert).toBe('meta-nonce-xyz')
    expect(metaDoc.head.children.length).toBe(1)

    let styleNonceAtInsert: string | undefined
    const styleDoc = makeDocumentStub({
      existingStyleNonce: 'existing-style-nonce-789',
      onInsertBefore: (el) => {
        styleNonceAtInsert = el.nonce
      },
    })
    vi.stubGlobal('document', styleDoc)

    createCSSVariablesThemeProvider({
      themes: [lightTheme, darkTheme],
      defaultTheme: 'light',
      strategy: 'nonce',
    })
    expect(styleNonceAtInsert).toBe('existing-style-nonce-789')
    expect(styleDoc.head.children.length).toBe(1)
  })

  it('strategy="nonce" injects zero <style> tags when no nonce is configured or present in DOM', () => {
    const docStub = makeDocumentStub()
    vi.stubGlobal('document', docStub)

    const p = createCSSVariablesThemeProvider({
      themes: [lightTheme, darkTheme],
      defaultTheme: 'light',
      strategy: 'nonce',
    })

    p.toggleMode()
    expect(docStub.head.children.length).toBe(0)
    expect(docStub.createElement).not.toHaveBeenCalled()
    expect(docStub.documentElement.setAttribute).toHaveBeenCalledWith('data-mol-mode', 'dark')
  })

  it('generateThemesCSS produces zero-specificity :where() CSS without touching the DOM', () => {
    const customLight = {
      ...lightTheme,
      colors: { ...lightTheme.colors, primary: '#123456' },
    }
    const css = generateThemesCSS([customLight, darkTheme], 'brand')

    expect(css).toMatch(/:where\(:root\)/)
    expect(css).toMatch(/:where\(\[data-brand-mode="light"\]\)/)
    expect(css).toMatch(/:where\(\[data-brand-mode="dark"\]\)/)
    expect(css).toContain('--brand-color-primary: #123456;')
    const stripped = css.replace(/:where\([^)]+\)/g, '')
    expect(stripped).not.toMatch(/\[data-brand-mode/)
    expect(stripped).not.toMatch(/:root/)
  })

  it('applyThemeModeToDocument updates attributes and mode marker without creating a <style> tag', () => {
    const docStub = makeDocumentStub()
    vi.stubGlobal('document', docStub)
    const marker = vi.fn()
    setModeMarker(marker)

    applyThemeModeToDocument(darkTheme, 'app')

    expect(docStub.createElement).not.toHaveBeenCalled()
    expect(docStub.documentElement.setAttribute).toHaveBeenCalledWith('data-app-theme', 'dark')
    expect(docStub.documentElement.setAttribute).toHaveBeenCalledWith('data-app-mode', 'dark')
    expect(marker).toHaveBeenCalledWith(docStub.documentElement, 'dark')
  })
})
