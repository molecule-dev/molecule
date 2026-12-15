import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { RouterProvider } from '@molecule/app-react'
import { createMemoryRouter } from '@molecule/app-routing'
import * as UI from '@molecule/app-ui'

import { SafeLink } from '../SafeLink.js'
import type { SafeLinkProps } from '../types.js'

afterEach(() => {
  vi.restoreAllMocks()
})

/**
 * Render `<SafeLink>` inside a molecule memory router seeded at `currentPath` and
 * return the rendered HTML. Server-side rendering keeps the test free of
 * a jsdom dependency — we only need to assert the emitted `href`.
 */
function renderAt(currentPath: string, props: SafeLinkProps): string {
  const router = createMemoryRouter({ initialEntries: [currentPath] })
  return renderToStaticMarkup(
    createElement(RouterProvider, {
      router,
      children: createElement(SafeLink, props, props.children ?? 'link'),
    }),
  )
}

/** Pull the `href` attribute out of the single anchor in the markup. */
function hrefOf(html: string): string | null {
  const m = html.match(/href="([^"]*)"/)
  return m ? m[1] : null
}

describe('SafeLink', () => {
  it('renders an anchor with the children as content', () => {
    const html = renderAt('/dashboard', { to: '/settings', children: 'Settings' })
    expect(html).toContain('<a')
    expect(html).toContain('>Settings</a>')
  })

  it('renders composed children inside the anchor and resolves className through the ClassMap', () => {
    vi.spyOn(UI, 'hasClassMap').mockReturnValue(true)
    vi.spyOn(UI, 'getClassMap').mockReturnValue(
      UI.createEchoClassMap({ cn: (...classes) => ['resolved-link', ...classes].join(' ') }),
    )
    const html = renderAt('/dashboard', {
      to: '/settings',
      className: 'nav-item nav-emphasis',
      children: createElement('strong', null, 'Settings'),
    })
    expect(html).toContain('class="resolved-link nav-item nav-emphasis"')
    expect(html).toContain('><strong>Settings</strong></a>')
  })

  it('leaves the href untouched when target differs from the current path', () => {
    const html = renderAt('/dashboard', { to: '/settings' })
    expect(hrefOf(html)).toBe('/settings')
  })

  it('appends #top when target exactly matches the current path', () => {
    const html = renderAt('/settings', { to: '/settings' })
    expect(hrefOf(html)).toBe('/settings#top')
  })

  it('treats current path + trailing slash as a same-path match', () => {
    // location.pathname === '/settings', to === '/settings/' → samePath via
    // the `pathname + '/' === to` branch; trailing slash is stripped before #top.
    const html = renderAt('/settings', { to: '/settings/' })
    expect(hrefOf(html)).toBe('/settings#top')
  })

  it('strips a trailing slash from the target before appending #top', () => {
    const html = renderAt('/blog/', { to: '/blog/' })
    expect(hrefOf(html)).toBe('/blog#top')
  })

  it('does not match when only a path prefix overlaps', () => {
    const html = renderAt('/settings', { to: '/settings/profile' })
    expect(hrefOf(html)).toBe('/settings/profile')
  })

  it('forwards arbitrary anchor props (className, etc.) to the underlying Link', () => {
    const router = createMemoryRouter({ initialEntries: ['/x'] })
    const html = renderToStaticMarkup(
      createElement(RouterProvider, {
        router,
        children: createElement(SafeLink, { to: '/y', className: 'nav-item' }, 'Y'),
      }),
    )
    expect(html).toContain('class="nav-item"')
  })

  it('exposes a default export equal to the named export', async () => {
    const mod = await import('../SafeLink.js')
    expect(mod.default).toBe(mod.SafeLink)
  })
})
