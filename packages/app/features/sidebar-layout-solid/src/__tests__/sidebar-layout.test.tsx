// @vitest-environment jsdom
/**
 * Unit tests for the Solid `SidebarLayout` — a port of
 * `@molecule/app-sidebar-layout-react/src/__tests__/sidebar-layout.test.tsx`:
 * the same behavioral assertions, rendered with Solid in jsdom and asserted on
 * the markup the component produces.
 *
 * @module
 */

import type { JSX } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, describe, expect, it, vi } from 'vitest'

// The current location the `useLocation` fake reads, so a test can move the
// active path before it renders.
const locationState = vi.hoisted(() => ({ pathname: '/dashboard' }))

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

// The router markers: `Link` renders an anchor, `RoutedView` renders the
// routed page, and the location is the current {@link locationState}. The
// binding's `t` resolves a key's inline English default; the nav label's own
// test file exercises a marking provider.
vi.mock('@molecule/app-solid', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Link: (props: { to: string; children?: JSX.Element } & Record<string, unknown>) => {
    const { to, children, ...anchor } = props
    return (
      <a {...anchor} href={to} data-link="">
        {children}
      </a>
    )
  },
  RoutedView: () => <div data-outlet="" />,
  useLocation: () => () => ({ pathname: locationState.pathname, search: '', hash: '' }),
  useTranslation: () => ({
    t: (
      key: string,
      _values: Record<string, unknown> | undefined,
      opts?: { defaultValue?: string },
    ) => opts?.defaultValue ?? key,
  }),
}))

const { SidebarLayout } = await import('../SidebarLayout.jsx')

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

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  locationState.pathname = '/dashboard'
})

/** Renders a {@link SidebarLayout} and returns the markup it produced. */
function mount(view: () => JSX.Element): string {
  const host = document.createElement('div')
  document.body.appendChild(host)
  disposers.push(render(view, host))
  return host.innerHTML
}

describe('SidebarLayout', () => {
  it('renders the brand link with the app name', () => {
    const markup = mount(() => <SidebarLayout appName="Acme" navItems={navItems} />)
    expect(markup).toContain('Acme')
  })

  it('renders a link per nav item with its label', () => {
    const markup = mount(() => <SidebarLayout appName="Acme" navItems={navItems} />)
    expect(markup).toContain('Dashboard')
    expect(markup).toContain('Settings')
    expect(markup).toContain('data-mol-id="nav-dashboard"')
    expect(markup).toContain('data-mol-id="nav-settings"')
  })

  it('marks the nav item matching the current path as aria-current', () => {
    const markup = mount(() => <SidebarLayout appName="Acme" navItems={navItems} />)
    expect(markup.match(/aria-current="page"/g) ?? []).toHaveLength(1)
  })

  it('renders the routed page in main when it has no children', () => {
    const markup = mount(() => <SidebarLayout appName="Acme" navItems={navItems} />)
    expect(markup).toMatch(/<main[^>]*><div data-outlet=""><\/div><\/main>/)
  })

  it('renders its children instead of the routed page', () => {
    const markup = mount(() => (
      <SidebarLayout appName="Acme" navItems={navItems}>
        <p>Page body</p>
      </SidebarLayout>
    ))
    expect(markup).toMatch(/<main[^>]*><p>Page body<\/p><\/main>/)
    expect(markup).not.toContain('data-outlet')
  })

  it('renders the userMenu and themeToggle slots', () => {
    const markup = mount(() => (
      <SidebarLayout
        appName="Acme"
        navItems={navItems}
        userMenu={<div data-user-menu="" />}
        themeToggle={<div data-theme="" />}
      />
    ))
    expect(markup).toContain('data-user-menu=""')
    expect(markup).toContain('data-theme=""')
  })

  it('labels the nav region and forwards className', () => {
    const markup = mount(() => (
      <SidebarLayout
        appName="Acme"
        navItems={navItems}
        navAriaLabel="Main nav"
        className="sbl-cls"
      />
    ))
    expect(markup).toContain('aria-label="Main nav"')
    expect(markup).toContain('sbl-cls')
  })

  describe('ClassMap tokens (styling-agnostic)', () => {
    it('routes the shell / surfaces / borders through cm.* tokens', () => {
      const markup = mount(() => <SidebarLayout appName="Acme" navItems={navItems} />)
      expect(markup).toContain('cm-pageShell cm-page')
      expect(markup).toContain('cm-surface cm-borderR')
      const withSlot = mount(() => (
        <SidebarLayout appName="Acme" navItems={navItems} userMenu={<div data-user-menu="" />} />
      ))
      expect(classTokens(withSlot)).toContain('cm-borderT')
      expect(markup).toContain('cm-pageShellContent')
    })

    it('styles the active vs inactive nav item with real theme tokens', () => {
      const markup = mount(() => <SidebarLayout appName="Acme" navItems={navItems} />)
      expect(markup).toContain('cm-bgPrimaryContainer cm-textOnPrimaryContainer')
      expect(markup).toContain('cm-textMuted cm-link')
      expect(classTokens(markup)).toContain('cm-roundedFull')
    })

    it('writes no class outside the ClassMap on any element', () => {
      const markup = mount(() => (
        <SidebarLayout appName="Acme" navItems={navItems} userMenu={<div data-user-menu="" />} />
      ))
      expect(ownClasses(markup)).toEqual([])
    })

    it('keeps the documented Material Symbols icon-font exception for nav icons', () => {
      const markup = mount(() => (
        <SidebarLayout
          appName="Acme"
          navItems={[{ to: '/dashboard', key: 'dashboard', icon: 'dashboard', label: 'Dashboard' }]}
        />
      ))
      expect(markup).toContain('cm-iconGlyphFont')
      expect(markup).toContain('>dashboard<')
    })
  })

  describe('stack-agnostic sidebar width', () => {
    it('defaults to the md preset (240px) applied via inline style, not a class', () => {
      const markup = mount(() => <SidebarLayout appName="Acme" navItems={navItems} />)
      expect(markup).toContain('width: 240px')
    })

    it('maps sidebarWidth presets to fixed pixel widths', () => {
      expect(
        mount(() => <SidebarLayout appName="A" navItems={navItems} sidebarWidth="sm" />),
      ).toContain('width: 208px')
      expect(
        mount(() => <SidebarLayout appName="A" navItems={navItems} sidebarWidth="md" />),
      ).toContain('width: 240px')
      expect(
        mount(() => <SidebarLayout appName="A" navItems={navItems} sidebarWidth="lg" />),
      ).toContain('width: 256px')
    })

    it('accepts an explicit pixel number', () => {
      const markup = mount(() => (
        <SidebarLayout appName="A" navItems={navItems} sidebarWidth={300} />
      ))
      expect(markup).toContain('width: 300px')
    })

    it('parses the deprecated sidebarWidthClass to pixels without emitting the class', () => {
      const markup = mount(() => (
        <SidebarLayout appName="A" navItems={navItems} sidebarWidthClass="w-64" />
      ))
      expect(markup).toContain('width: 256px')
      expect(markup).not.toContain('w-64')
    })

    it('lets sidebarWidth take precedence over the deprecated sidebarWidthClass', () => {
      const markup = mount(() => (
        <SidebarLayout appName="A" navItems={navItems} sidebarWidth="sm" sidebarWidthClass="w-64" />
      ))
      expect(markup).toContain('width: 208px')
      expect(markup).not.toContain('width: 256px')
    })

    it('gives the main content area minWidth:0 so it can shrink in the flex row', () => {
      const markup = mount(() => <SidebarLayout appName="Acme" navItems={navItems} />)
      expect(markup).toMatch(/min-width:\s*0px/)
    })
  })
})
