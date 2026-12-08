import type { ReactElement, ReactNode } from 'react'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

import { RouterProvider } from '@molecule/app-react'
import { createMemoryRouter } from '@molecule/app-routing'

// A Proxy ClassMap that echoes each accessed member name back as its token, so
// tests can assert *which* cm.* member a class came from (e.g. `cm-pageShell`,
// `cm-surface`, `cm-textMuted`) without naming the class of any styling library:
// the prefix keeps a member whose name is also a class (`cm-uppercase`) apart from
// it. It also records every token it handed out: a class in the markup that is not
// one of them was written by the component itself, which `ownClasses` finds.
const given = vi.hoisted(() => new Set<string>())
vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => {
    const handler: ProxyHandler<Record<string, unknown>> = {
      get(_t, prop) {
        if (prop === 'cn') {
          return (...cls: unknown[]) =>
            cls
              .flat(Infinity)
              .map((c) => (typeof c === 'function' ? c() : c))
              .filter((c) => typeof c === 'string' && c.length > 0)
              .join(' ')
        }
        const token = `cm-${String(prop)}`
        given.add(token)
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

// The bonded i18n provider resolves a key's inline English default; the nav
// label's own test file exercises a marking provider. Everything else (the
// real `RouterProvider`, `useLocation`, `RoutedView` and `Link`) stays real.
vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (
      key: string,
      _values: Record<string, unknown> | undefined,
      opts?: { defaultValue?: string },
    ) => opts?.defaultValue ?? key,
  }),
}))

const { SidebarLayout } = await import('../SidebarLayout.js')

/** The page the routing bond renders where the layout puts its routed view. */
const RoutedPage = (): ReactElement => createElement('div', { 'data-outlet': '' })

/**
 * Renders a layout under a memory router at `path`, with {@link RoutedPage} as the routed view.
 *
 * @param el - The layout.
 * @param path - The router's location.
 * @returns The markup.
 */
const html = (el: ReactNode, path = '/dashboard'): string =>
  renderToStaticMarkup(
    createElement(RouterProvider, {
      router: createMemoryRouter({ initialEntries: [path] }),
      routedView: RoutedPage,
      children: el,
    }),
  )

const navItems = [
  { to: '/dashboard', key: 'dashboard', label: 'Dashboard' },
  { to: '/settings', key: 'settings', label: 'Settings' },
]

/** Collects every class token the markup's `class="…"` attributes carry. */
function classTokens(markup: string): string[] {
  return Array.from(markup.matchAll(/\sclass="([^"]*)"/g)).flatMap(([, value]) =>
    value.split(/\s+/),
  )
}

/**
 * The distinct class tokens the markup carries that the ClassMap never gave, in order: with the
 * echoing ClassMap every `cm.*` call comes back as a member's name, so each of these the component
 * wrote itself.
 */
function ownClasses(markup: string): string[] {
  return Array.from(new Set(classTokens(markup).filter((token) => token && !given.has(token))))
}

describe('SidebarLayout', () => {
  it('renders the brand link with the app name', () => {
    const markup = html(createElement(SidebarLayout, { appName: 'Acme', navItems }))
    expect(markup).toContain('Acme')
  })

  it('renders a link per nav item with its label', () => {
    const markup = html(createElement(SidebarLayout, { appName: 'Acme', navItems }))
    expect(markup).toContain('Dashboard')
    expect(markup).toContain('Settings')
    expect(markup).toContain('data-mol-id="nav-dashboard"')
    expect(markup).toContain('data-mol-id="nav-settings"')
  })

  it('marks the nav item matching the current path as aria-current', () => {
    const markup = html(createElement(SidebarLayout, { appName: 'Acme', navItems }))
    expect(markup.match(/aria-current="page"/g) ?? []).toHaveLength(1)
  })

  it('renders the routed page in main when it has no children', () => {
    const markup = html(createElement(SidebarLayout, { appName: 'Acme', navItems }))
    expect(markup).toMatch(/<main[^>]*><div data-outlet=""><\/div><\/main>/)
  })

  it('renders its children instead of the routed page', () => {
    const markup = html(
      createElement(
        SidebarLayout,
        { appName: 'Acme', navItems },
        createElement('p', null, 'Page body'),
      ),
    )
    expect(markup).toMatch(/<main[^>]*><p>Page body<\/p><\/main>/)
    expect(markup).not.toContain('data-outlet')
  })

  it('renders the userMenu and themeToggle slots', () => {
    const markup = html(
      createElement(SidebarLayout, {
        appName: 'Acme',
        navItems,
        userMenu: createElement('div', { 'data-user-menu': '' }),
        themeToggle: createElement('div', { 'data-theme': '' }),
      }),
    )
    expect(markup).toContain('data-user-menu=""')
    expect(markup).toContain('data-theme=""')
  })

  it('labels the nav region and forwards className', () => {
    const markup = html(
      createElement(SidebarLayout, {
        appName: 'Acme',
        navItems,
        navAriaLabel: 'Main nav',
        className: 'sbl-cls',
      }),
    )
    expect(markup).toContain('aria-label="Main nav"')
    expect(markup).toContain('sbl-cls')
  })

  describe('ClassMap tokens (styling-agnostic)', () => {
    it('routes the shell / surfaces / borders through cm.* tokens', () => {
      const markup = html(createElement(SidebarLayout, { appName: 'Acme', navItems }))
      // Outer shell + page background/text (emitted together by cm.cn).
      expect(markup).toContain('cm-pageShell cm-page')
      // Aside surface + right border.
      expect(markup).toContain('cm-surface cm-borderR')
      // Bottom slot divider (top border) via cm token, when a slot is present.
      const withSlot = html(
        createElement(SidebarLayout, {
          appName: 'Acme',
          navItems,
          userMenu: createElement('div', { 'data-user-menu': '' }),
        }),
      )
      expect(classTokens(withSlot)).toContain('cm-borderT')
      // Main content area token.
      expect(markup).toContain('cm-pageShellContent')
    })

    it('styles the active vs inactive nav item with real theme tokens', () => {
      const markup = html(createElement(SidebarLayout, { appName: 'Acme', navItems }))
      // Active item: the primary CONTAINER pair, whose two halves the theme
      // defines against each other. It must not go back to
      // `bgPrimarySubtle textPrimary` — the brand colour as text on a 10% tint
      // of itself measured 1.98:1 on an amber flagship and 4.48:1 on a blue
      // one, both under the 4.5 AA floor, and no shade of a warm hue satisfies
      // both that and the button fill the same token has to serve.
      expect(markup).toContain('cm-bgPrimaryContainer cm-textOnPrimaryContainer')
      // Inactive items: muted text + link hover affordance.
      expect(markup).toContain('cm-textMuted cm-link')
      // Pill radius token applied to nav items.
      expect(classTokens(markup)).toContain('cm-roundedFull')
    })

    it('writes no class outside the ClassMap on any element', () => {
      const markup = html(
        createElement(SidebarLayout, {
          appName: 'Acme',
          navItems,
          userMenu: createElement('div', { 'data-user-menu': '' }),
        }),
      )
      expect(ownClasses(markup)).toEqual([])
    })

    it('keeps the documented Material Symbols icon-font exception for nav icons', () => {
      const markup = html(
        createElement(SidebarLayout, {
          appName: 'Acme',
          navItems: [{ to: '/dashboard', key: 'dashboard', icon: 'dashboard', label: 'Dashboard' }],
        }),
      )
      expect(markup).toContain('cm-iconGlyphFont')
      expect(markup).toContain('>dashboard<')
    })
  })

  describe('stack-agnostic sidebar width', () => {
    it('defaults to the md preset (240px) applied via inline style, not a class', () => {
      const markup = html(createElement(SidebarLayout, { appName: 'Acme', navItems }))
      expect(markup).toContain('width:240px')
    })

    it('maps sidebarWidth presets to fixed pixel widths', () => {
      expect(
        html(createElement(SidebarLayout, { appName: 'A', navItems, sidebarWidth: 'sm' })),
      ).toContain('width:208px')
      expect(
        html(createElement(SidebarLayout, { appName: 'A', navItems, sidebarWidth: 'md' })),
      ).toContain('width:240px')
      expect(
        html(createElement(SidebarLayout, { appName: 'A', navItems, sidebarWidth: 'lg' })),
      ).toContain('width:256px')
    })

    it('accepts an explicit pixel number', () => {
      const markup = html(
        createElement(SidebarLayout, { appName: 'A', navItems, sidebarWidth: 300 }),
      )
      expect(markup).toContain('width:300px')
    })

    it('parses the deprecated sidebarWidthClass to pixels without emitting the class', () => {
      const markup = html(
        createElement(SidebarLayout, { appName: 'A', navItems, sidebarWidthClass: 'w-64' }),
      )
      expect(markup).toContain('width:256px') // 64 * 4px
      // The legacy Tailwind class is parsed, never re-emitted (no coupling).
      expect(markup).not.toContain('w-64')
    })

    it('lets sidebarWidth take precedence over the deprecated sidebarWidthClass', () => {
      const markup = html(
        createElement(SidebarLayout, {
          appName: 'A',
          navItems,
          sidebarWidth: 'sm',
          sidebarWidthClass: 'w-64',
        }),
      )
      expect(markup).toContain('width:208px')
      expect(markup).not.toContain('width:256px')
    })

    it('gives the main content area minWidth:0 so it can shrink in the flex row', () => {
      const markup = html(createElement(SidebarLayout, { appName: 'Acme', navItems }))
      expect(markup).toContain('min-width:0')
    })
  })
})
