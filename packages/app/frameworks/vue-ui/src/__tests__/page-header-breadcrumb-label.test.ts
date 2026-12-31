// @vitest-environment jsdom
/**
 * PageHeader names its breadcrumb `<nav>` landmark through `t()` (the way
 * Modal names its close button), so a screen reader announces it in the
 * active language instead of hardcoded English. Rendered with real Vue; only
 * the translation hook is stubbed.
 *
 * @module
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => {
    const handler: ProxyHandler<Record<string, unknown>> = {
      get(_t, prop) {
        if (prop === 'cn') {
          return (...cls: unknown[]) =>
            cls
              .flat(Infinity)
              .filter((c) => typeof c === 'string' && c.length > 0)
              .join(' ')
        }
        // PageHeader calls `cm.flex({ justify, align })`; every other token is
        // read as a plain string (`class: cm.pageHeader`).
        if (prop === 'flex') {
          return () => 'flex'
        }
        return String(prop)
      },
    }
    return new Proxy({}, handler)
  },
}))

// A provider whose `t` marks the key it was asked for, so the assertion sees
// the key PageHeader renders with, not a translated string.
vi.mock('@molecule/app-vue', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (key: string) => `⟦${key}⟧`,
  }),
}))

import { createApp, h } from 'vue'

import { createMemoryRouter } from '@molecule/app-routing'

const { moleculePlugin } = await import('@molecule/app-vue')
const { PageHeader } = await import('../components/PageHeader.js')

afterEach(() => {
  document.body.innerHTML = ''
})

describe('PageHeader heading and breadcrumb contract', () => {
  it('renders title as an <h1> heading element and description as <p>', () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () =>
        h(PageHeader, {
          title: 'Dashboard',
          description: 'Live project metrics',
        }),
    })
    app.mount(host)
    try {
      const h1 = host.querySelector('h1')
      expect(h1).not.toBeNull()
      expect(h1?.tagName).toBe('H1')
      expect(h1?.textContent).toBe('Dashboard')

      const desc = host.querySelector('p')
      expect(desc?.textContent).toBe('Live project metrics')
    } finally {
      app.unmount()
    }
  })

  it('omits <h1> when title is omitted and custom children are supplied', () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () =>
        h(PageHeader, null, {
          default: () => h('h2', 'Custom Header Content'),
        }),
    })
    app.mount(host)
    try {
      expect(host.querySelector('h1')).toBeNull()
      expect(host.querySelector('h2')?.textContent).toBe('Custom Header Content')
    } finally {
      app.unmount()
    }
  })

  it('PageHeader names its breadcrumb landmark through t()', () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const router = createMemoryRouter({ initialEntries: ['/reports'] })
    const app = createApp({
      render: () =>
        h(PageHeader, {
          title: 'Dashboard',
          breadcrumbs: [{ label: 'Home', href: '/' }, { label: 'Reports' }],
        }),
    })
    // A breadcrumb with an href is a router link, which an app always mounts inside its router.
    app.use(moleculePlugin, { router })
    app.mount(host)
    try {
      const nav = host.querySelector('nav')
      expect(nav).not.toBeNull()
      expect(nav?.getAttribute('aria-label')).toBe('⟦ui.pageHeader.breadcrumbs⟧')
      const link = nav?.querySelector('a')
      expect(link?.getAttribute('href')).toBe('/')
      expect(link?.classList.contains('pageHeaderBreadcrumbItem')).toBe(true)
      const click = new MouseEvent('click', { bubbles: true, cancelable: true })
      link?.dispatchEvent(click)
      expect(click.defaultPrevented).toBe(true)
      expect(router.getLocation().pathname).toBe('/')
    } finally {
      app.unmount()
      router.destroy?.()
    }
  })
})
