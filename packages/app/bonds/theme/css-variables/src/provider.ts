/**
 * CSS variables theme provider implementation.
 *
 * Applies theme values as CSS custom properties to the document root,
 * enabling framework-agnostic theming via standard CSS.
 *
 * @module
 */

import { applyMode } from '@molecule/app-styling'
import type { Theme, ThemeProvider } from '@molecule/app-theme'

import { darkTheme, lightTheme } from './themes.js'
import type {
  CSSVariablesThemeConfig,
  CSSVariablesThemeStrategy,
  ThemeStorageAdapter,
} from './types.js'

/**
 * Converts a camelCase string to kebab-case (e.g. `'primaryColor'` → `'primary-color'`).
 * @param str - The camelCase string to convert.
 * @returns The kebab-case string.
 */
function camelToKebab(str: string): string {
  return str.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)
}

/**
 * Build the declaration body (CSS custom-property lines) for a single theme.
 */
function buildDeclarations(theme: Theme, prefix: string): string {
  const lines: string[] = []
  for (const [key, value] of Object.entries(theme.colors)) {
    lines.push(`  --${prefix}-color-${camelToKebab(key)}: ${value};`)
  }
  for (const [key, value] of Object.entries(theme.spacing)) {
    lines.push(`  --${prefix}-spacing-${key}: ${value};`)
  }
  for (const [key, value] of Object.entries(theme.borderRadius)) {
    lines.push(`  --${prefix}-radius-${key}: ${value};`)
  }
  for (const [key, value] of Object.entries(theme.shadows)) {
    lines.push(`  --${prefix}-shadow-${key}: ${value};`)
  }
  for (const [key, value] of Object.entries(theme.typography.fontFamily)) {
    lines.push(`  --${prefix}-font-${key}: ${value};`)
  }
  for (const [key, value] of Object.entries(theme.typography.fontSize)) {
    lines.push(`  --${prefix}-text-${key}: ${value};`)
  }
  for (const [key, value] of Object.entries(theme.typography.fontWeight)) {
    lines.push(`  --${prefix}-font-weight-${key}: ${String(value)};`)
  }
  for (const [key, value] of Object.entries(theme.typography.lineHeight)) {
    lines.push(`  --${prefix}-leading-${key}: ${String(value)};`)
  }
  for (const [key, value] of Object.entries(theme.breakpoints)) {
    lines.push(`  --${prefix}-breakpoint-${camelToKebab(key)}: ${value};`)
  }
  for (const [key, value] of Object.entries(theme.transitions)) {
    lines.push(`  --${prefix}-transition-${key}: ${value};`)
  }
  for (const [key, value] of Object.entries(theme.zIndex)) {
    lines.push(`  --${prefix}-z-${key}: ${String(value)};`)
  }
  return lines.join('\n')
}

/**
 * Pure CSS generator for a set of themes using zero-specificity `:where()` rules.
 *
 * Produces one baseline `:where(:root)` rule (from the first light theme, or
 * `themes[0]`) plus one `:where([data-{prefix}-mode="<mode>"])` rule per theme.
 * Because `:where()` carries zero specificity, an app's own `theme.css`
 * (`:root { ... }` or `[data-mol-mode="dark"] { ... }`) always wins while apps
 * without `theme.css` still receive every `--{prefix}-*` custom property.
 *
 * Safe to run at build time or in SSR (performs zero DOM access).
 *
 * @param themes - Registered themes to render into CSS custom properties.
 * @param prefix - CSS variable prefix (default: `'mol'`).
 * @returns CSS text containing the zero-specificity custom-property rules.
 */
export function generateThemesCSS(themes: readonly Theme[], prefix = 'mol'): string {
  const rules: string[] = []
  // Default (light/baseline) rule: always present, selects :root unconditionally
  // inside :where(), so specificity is 0,0,0.
  const baseline = themes.find((t) => t.mode === 'light') || themes[0]
  if (baseline) {
    rules.push(`:where(:root) {\n${buildDeclarations(baseline, prefix)}\n}`)
  }
  // Per-mode rules: fire when the active mode attribute matches.
  for (const t of themes) {
    rules.push(`:where([data-${prefix}-mode="${t.mode}"]) {\n${buildDeclarations(t, prefix)}\n}`)
  }
  return rules.join('\n\n')
}

/**
 * Applies the active theme's identity and mode markers to `document.documentElement`
 * without creating or mutating any `<style>` element.
 *
 * Updates `data-{prefix}-theme`, `data-{prefix}-mode`, and notifies the active
 * styling bond via `applyMode(root, activeTheme.mode)` (for example, toggling
 * `.dark` on `<html>` when a Tailwind styling bond is wired).
 *
 * @param activeTheme - Active theme whose `name` and `mode` are applied.
 * @param prefix - Attribute prefix (default: `'mol'`).
 */
export function applyThemeModeToDocument(
  activeTheme: Pick<Theme, 'name' | 'mode'>,
  prefix = 'mol',
): void {
  if (typeof document === 'undefined') return

  const root = document.documentElement
  // Set data attributes for CSS selectors
  root.setAttribute(`data-${prefix}-theme`, activeTheme.name)
  root.setAttribute(`data-${prefix}-mode`, activeTheme.mode)

  // Tell the styling bond the mode. Many app stylesheets read it from a class on the root rather
  // than from the attribute above (an app's own `dark` variant); the Tailwind bonds mark that
  // class when a theme announces its mode here, so this bond names no class of its own.
  applyMode(root, activeTheme.mode)
}

/**
 * Resolves the effective stylesheet delivery strategy from config options.
 * @param config - Strategy, stylesheet toggle, and optional CSP nonce.
 * @returns The active stylesheet strategy.
 */
function resolveThemeStrategy(
  config: Pick<CSSVariablesThemeConfig, 'strategy' | 'applyStyleSheet' | 'nonce'>,
): CSSVariablesThemeStrategy {
  if (config.strategy) return config.strategy
  if (config.applyStyleSheet === false) return 'external'
  if (config.nonce?.trim()) return 'nonce'
  return 'runtime'
}

/**
 * Resolves a CSP nonce from explicit config, `<meta name="csp-nonce">`, or an
 * existing `style[nonce]` element in the document.
 * @param configuredNonce - Explicit nonce from provider configuration, if any.
 * @returns A trimmed non-empty nonce, or `undefined` when unavailable.
 */
function resolveCspNonce(configuredNonce?: string): string | undefined {
  const direct = configuredNonce?.trim()
  if (direct) return direct
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
    return undefined
  }
  const meta = document.querySelector('meta[name="csp-nonce"]')
  const metaContent = meta?.getAttribute?.('content')?.trim()
  if (metaContent) return metaContent
  const existingStyle = document.querySelector('style[nonce]') as HTMLStyleElement | null
  const styleNonce =
    (typeof existingStyle?.nonce === 'string' && existingStyle.nonce.trim()) ||
    existingStyle?.getAttribute?.('nonce')?.trim()
  return styleNonce || undefined
}

/**
 * Apply the active theme to the document according to the configured strategy.
 *
 * - `'external'`: updates `data-{prefix}-theme`, `data-{prefix}-mode`, and calls
 *   `applyMode()` without injecting any `<style>` element (strict CSP safe).
 * - `'nonce'`: populates a `:where()` `<style>` element and assigns `style.nonce`
 *   before inserting it into `<head>`. Skips `<style>` injection if no nonce is
 *   available.
 * - `'runtime'`: injects or updates the single zero-specificity `:where()`
 *   `<style>` element at the top of `<head>`.
 *
 * @param themes - All themes registered with the provider.
 * @param activeTheme - The currently-selected theme (drives data-attrs + class).
 * @param prefix - CSS variable prefix (e.g. `'mol'` -> `--mol-color-primary`).
 * @param strategy - Stylesheet delivery strategy (`'external' | 'nonce' | 'runtime'`).
 * @param nonce - Optional explicit CSP nonce.
 */
function applyThemeToDocument(
  themes: Theme[],
  activeTheme: Theme,
  prefix: string,
  strategy: CSSVariablesThemeStrategy,
  nonce?: string,
): void {
  if (typeof document === 'undefined') return

  if (strategy !== 'external') {
    const resolvedNonce = strategy === 'nonce' ? resolveCspNonce(nonce) : nonce?.trim() || undefined

    if (strategy === 'runtime' || resolvedNonce) {
      const styleId = `${prefix}-theme-vars`
      const css = generateThemesCSS(themes, prefix)
      let style = document.getElementById(styleId) as HTMLStyleElement | null
      if (!style) {
        style = document.createElement('style')
        style.id = styleId
        if (resolvedNonce) {
          style.nonce = resolvedNonce
        }
        // Populate nonce and CSS text BEFORE inserting into <head> so strict CSP
        // checks the nonce at insertion time.
        style.textContent = css
        // Insert as early as possible so source-order ties go to app stylesheets
        // imported later. The :where() wrapper makes specificity moot, but
        // injecting at <head> top is the safest belt-and-braces.
        const head = document.head || document.documentElement
        head.insertBefore(style, head.firstChild)
      } else {
        if (resolvedNonce && style.nonce !== resolvedNonce) {
          style.nonce = resolvedNonce
        }
        if (style.textContent !== css) {
          style.textContent = css
        }
      }
    }
  }

  applyThemeModeToDocument(activeTheme, prefix)
}

/**
 * Reads the optional browser store only when its accessor and methods are available.
 *
 * @returns The browser theme store when available.
 */
function getBrowserStorage(): ThemeStorageAdapter | undefined {
  try {
    if (typeof localStorage === 'undefined') return undefined
    const storage = localStorage
    if (typeof storage?.getItem === 'function' && typeof storage.setItem === 'function')
      return storage
  } catch (_error) {
    // Browsers can deny access to the storage property itself.
  }
  return undefined
}

/**
 * Creates a framework-agnostic ThemeProvider that applies theme tokens
 * as CSS custom properties on the document root element.
 *
 * @example
 * ```typescript
 * import { createCSSVariablesThemeProvider, lightTheme, darkTheme } from '@molecule/app-theme-css-variables'
 * import { setProvider } from '@molecule/app-theme'
 *
 * const provider = createCSSVariablesThemeProvider({
 *   themes: [lightTheme, darkTheme],
 *   defaultTheme: 'light',
 *   prefix: 'mol',
 *   strategy: 'external',
 *   persistKey: 'molecule-theme',
 * })
 *
 * setProvider(provider)
 * ```
 * @param config - Theme provider configuration (available themes, default theme, CSS variable prefix, strategy, persistence).
 * @returns A ThemeProvider that manages themes and optionally applies them to the document root.
 */
export function createCSSVariablesThemeProvider(config: CSSVariablesThemeConfig): ThemeProvider {
  const {
    themes,
    defaultTheme,
    prefix = 'mol',
    applyToDocument = true,
    nonce,
    persistKey,
    systemDefault = false,
  } = config

  const strategy = resolveThemeStrategy(config)
  const storage = config.storage ?? (persistKey ? getBrowserStorage() : undefined)

  // What a render without a browser starts on: no storage, no media query.
  const serverTheme: Theme = themes.find((t) => t.name === defaultTheme) || themes[0]
  let currentTheme: Theme = serverTheme

  const listeners = new Set<(theme: Theme) => void>()

  // Try to restore from storage adapter
  let restored = false
  if (persistKey && storage) {
    const saved = storage.getItem(persistKey)
    if (saved) {
      const found = themes.find((t) => t.name === saved)
      if (found) {
        currentTheme = found
        restored = true
      }
    }
  }

  // Nothing persisted: follow the OS preference when asked to (browser only),
  // and keep following live OS preference changes until the user pins a choice.
  let userPinned = restored
  if (systemDefault && typeof matchMedia === 'function') {
    const media = matchMedia('(prefers-color-scheme: dark)')
    if (!userPinned) {
      const mode = media.matches ? 'dark' : 'light'
      const found = themes.find((t) => t.mode === mode)
      if (found) currentTheme = found
    }
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', (event) => {
        if (userPinned) return
        const mode = event.matches ? 'dark' : 'light'
        const found = themes.find((t) => t.mode === mode)
        if (!found || found === currentTheme) return
        currentTheme = found
        if (applyToDocument) {
          applyThemeToDocument(themes, currentTheme, prefix, strategy, nonce)
        }
        listeners.forEach((fn) => fn(currentTheme))
      })
    }
  }

  // Apply initial theme
  if (applyToDocument) {
    applyThemeToDocument(themes, currentTheme, prefix, strategy, nonce)
  }

  const provider: ThemeProvider = {
    getTheme(): Theme {
      return currentTheme
    },

    setTheme(theme: Theme | string): void {
      const newTheme = typeof theme === 'string' ? themes.find((t) => t.name === theme) : theme
      if (!newTheme) return

      userPinned = true
      currentTheme = newTheme

      if (applyToDocument) {
        applyThemeToDocument(themes, currentTheme, prefix, strategy, nonce)
      }

      if (persistKey && storage) {
        storage.setItem(persistKey, currentTheme.name)
      }

      listeners.forEach((fn) => fn(currentTheme))
    },

    toggleMode(): void {
      const targetMode = currentTheme.mode === 'light' ? 'dark' : 'light'
      const newTheme = themes.find((t) => t.mode === targetMode)
      if (newTheme) provider.setTheme(newTheme)
    },

    subscribe(callback: (theme: Theme) => void): () => void {
      listeners.add(callback)
      return () => {
        listeners.delete(callback)
      }
    },

    getThemes(): Theme[] {
      return themes
    },

    getServerTheme(): Theme {
      return serverTheme
    },
  }

  return provider
}

const DEFAULT_THEMES: Theme[] = [lightTheme, darkTheme]
let defaultProvider: ThemeProvider | null = null

/** Lazily constructs the default client provider on first active consumption. */
function getDefaultProvider(): ThemeProvider {
  if (!defaultProvider) {
    defaultProvider = createCSSVariablesThemeProvider({
      themes: DEFAULT_THEMES,
      defaultTheme: 'light',
    })
  }
  return defaultProvider
}

/**
 * Default lazy CSS variables theme provider with light and dark themes.
 *
 * Importing this module performs zero DOM writes, storage reads, or
 * `matchMedia` subscriptions. The underlying provider initializes once on
 * first consumption (`getTheme`, `setTheme`, `toggleMode`, or `subscribe`),
 * while `getServerTheme()` and `getThemes()` remain side-effect-free.
 */
export const provider: ThemeProvider = {
  getTheme(): Theme {
    return getDefaultProvider().getTheme()
  },

  setTheme(theme: Theme | string): void {
    getDefaultProvider().setTheme(theme)
  },

  toggleMode(): void {
    getDefaultProvider().toggleMode()
  },

  subscribe(callback: (theme: Theme) => void): () => void {
    return getDefaultProvider().subscribe(callback)
  },

  getThemes(): Theme[] {
    return DEFAULT_THEMES
  },

  getServerTheme(): Theme {
    return lightTheme
  },
}
