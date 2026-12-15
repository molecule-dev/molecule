// @vitest-environment jsdom
/**
 * Unit tests for the Vue `StorefrontTopNav` — a port of
 * `@molecule/app-storefront-chrome-react/src/__tests__/StorefrontTopNav.test.tsx`:
 * the same behavioral assertions, rendered with Vue in jsdom and asserted on
 * the markup the component produces. The router link is the binding's real
 * `Link`, mounted inside the binding's router (the React suite mocked its
 * router links as plain anchors).
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

// The same ClassMap proxy the React tests use: each accessed member echoes its
// token back, so the components need no real styling bond.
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
        const token = String(prop)
        return (...args: unknown[]) => `mock-${token}-${args.join('-')}`
      },
    }
    return new Proxy({}, handler)
  },
}))

import { createApp, defineComponent, h, nextTick } from 'vue'

import { createMemoryRouter } from '@molecule/app-routing'
import { createRouterPlugin } from '@molecule/app-vue'

import { StorefrontAnnouncementBar } from '../StorefrontAnnouncementBar.js'
import { StorefrontFooter } from '../StorefrontFooter.js'
import {
  StorefrontFooterBottom,
  StorefrontFooterBrand,
  StorefrontFooterColumn,
  StorefrontFooterColumnHeading,
  StorefrontFooterColumns,
  StorefrontFooterCopyright,
  StorefrontFooterTagline,
  StorefrontFooterTitle,
} from '../StorefrontFooterParts.js'
import { StorefrontTopNav } from '../StorefrontTopNav.js'

/** The router every mount sits inside (the component's links need one). */
const router = createMemoryRouter({ initialEntries: ['/'] })

/** Mounts awaiting teardown. */
const mounted: Array<{ app: ReturnType<typeof createApp>; host: HTMLElement }> = []

/**
 * Mounts a {@link StorefrontTopNav} with the given props and returns its host.
 *
 * @param props - The component's props.
 * @returns The host element.
 */
const renderTopNav = (props: Record<string, unknown>): HTMLElement => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(StorefrontTopNav, props)
  app.use(createRouterPlugin(router))
  app.mount(host)
  mounted.push({ app, host })
  return host
}

/**
 * Clicks an element and settles the re-render Vue schedules.
 *
 * @param host - The mounted host.
 * @param selector - The element to click.
 */
const click = async (host: HTMLElement, selector: string): Promise<void> => {
  host.querySelector<HTMLElement>(selector)?.click()
  await nextTick()
}

afterEach(() => {
  for (const { app, host } of mounted.splice(0)) {
    app.unmount()
    host.remove()
  }
  document.body.innerHTML = ''
})

describe('StorefrontTopNav account/sign-in menu reachability', () => {
  it('renders the sign-in menu entry point WITHOUT a profileImageUrl (default avatar icon)', async () => {
    const host = renderTopNav({
      brand: 'Bazaar',
      isAuthenticated: false,
      unauthedMenu: [
        { to: '/login', label: 'Sign in', dataMolId: 'nav-login' },
        { to: '/signup', label: 'Create account', dataMolId: 'nav-signup' },
      ],
    })

    const trigger = host.querySelector('[data-mol-id="profile-trigger-01"]')
    expect(trigger).not.toBeNull()
    // no avatar image, but a default avatar icon fallback is present
    expect(host.querySelector('img')).toBeNull()
    expect(host.querySelector('[data-icon="person"]')).not.toBeNull()

    // the menu is genuinely reachable: opening it reveals the sign-in links
    await click(host, '[data-mol-id="profile-trigger-01"]')
    expect(host.textContent).toContain('Sign in')
    expect(host.textContent).toContain('Create account')
  })

  it('falls back to initials when profileInitials is set and no image', () => {
    const host = renderTopNav({
      brand: 'B',
      isAuthenticated: true,
      profileInitials: 'JD',
      authedMenu: [{ to: '/settings', label: 'My Account' }],
    })

    expect(host.querySelector('[data-mol-id="profile-trigger-01"]')).not.toBeNull()
    expect(host.textContent).toContain('JD')
    expect(host.querySelector('img')).toBeNull()
  })

  it('still renders the avatar image when profileImageUrl is present', () => {
    const host = renderTopNav({
      brand: 'B',
      isAuthenticated: true,
      profileImageUrl: '/me.png',
      profileImageAlt: 'Me',
      authedMenu: [{ to: '/settings', label: 'My Account' }],
    })

    const img = host.querySelector('img')
    expect(img).not.toBeNull()
    expect(img?.getAttribute('src')).toBe('/me.png')
    // entry point is still present alongside the avatar
    expect(host.querySelector('[data-mol-id="profile-trigger-01"]')).not.toBeNull()
  })

  it('opens the authed account menu (My Account + Sign Out) when signed in', async () => {
    const host = renderTopNav({
      brand: 'B',
      isAuthenticated: true,
      authedMenu: [{ to: '/settings', label: 'My Account' }],
      onSignOut: () => {},
    })

    await click(host, '[data-mol-id="profile-trigger-01"]')
    expect(host.textContent).toContain('My Account')
    expect(host.querySelector('[data-mol-id="profile-link-signout"]')).not.toBeNull()
  })
})

describe('Storefront chrome composability', () => {
  const mountNode = (renderFn: () => ReturnType<typeof h>): HTMLElement => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp(defineComponent({ render: renderFn }))
    app.use(createRouterPlugin(router))
    app.mount(host)
    mounted.push({ app, host })
    return host
  }

  it('renders StorefrontAnnouncementBar children and merges className', () => {
    const host = mountNode(() =>
      h(StorefrontAnnouncementBar, { className: 'ann-custom' }, () => [
        h('span', { 'data-ann-child': '' }, 'Custom promo'),
      ]),
    )
    expect(host.firstElementChild?.getAttribute('class')).toContain('ann-custom')
    expect(host.querySelector('[data-ann-child]')?.textContent).toBe('Custom promo')
  })

  it('renders StorefrontTopNav children and merges className', () => {
    const host = mountNode(() =>
      h(
        StorefrontTopNav,
        { brand: 'Bazaar', isAuthenticated: false, className: 'nav-custom' },
        () => [h('div', { 'data-nav-child': '' }, 'Quick search')],
      ),
    )
    expect(host.querySelector('header')?.getAttribute('class')).toContain('nav-custom')
    expect(host.querySelector('[data-nav-child]')?.textContent).toBe('Quick search')
  })

  it('renders StorefrontFooter children directly without requiring legacy props', () => {
    const host = mountNode(() =>
      h(StorefrontFooter, { className: 'ftr-custom' }, () => [
        h('div', { 'data-ftr-child': '' }, 'Custom footer'),
      ]),
    )
    const footer = host.querySelector('footer')
    expect(footer?.getAttribute('class')).toContain('ftr-custom')
    expect(footer?.querySelector('[data-ftr-child]')?.textContent).toBe('Custom footer')
    expect(footer?.children.length).toBe(1)
  })

  it('renders StorefrontFooter compound sub-components with children and className', () => {
    const host = mountNode(() =>
      h(StorefrontFooter, { className: 'ftr-root' }, () => [
        h(StorefrontFooterColumns, { className: 'ftr-cols', dataMolId: 'cols' }, () => [
          h(StorefrontFooterBrand, { className: 'ftr-brand', dataMolId: 'brand' }, () => [
            h(StorefrontFooterTitle, { className: 'ftr-title', dataMolId: 'title' }, () => [
              'Bazaar',
            ]),
            h(StorefrontFooterTagline, { className: 'ftr-tag', dataMolId: 'tag' }, () => [
              'Thoughtful goods',
            ]),
          ]),
          h(StorefrontFooterColumn, { className: 'ftr-col', dataMolId: 'col' }, () => [
            h(StorefrontFooterColumnHeading, { className: 'ftr-head', dataMolId: 'head' }, () => [
              'Shop',
            ]),
          ]),
        ]),
        h(StorefrontFooterBottom, { className: 'ftr-bot', dataMolId: 'bot' }, () => [
          h(StorefrontFooterCopyright, { className: 'ftr-copy', dataMolId: 'copy' }, () => [
            '© Bazaar',
          ]),
        ]),
      ]),
    )
    for (const token of [
      'ftr-cols',
      'ftr-brand',
      'ftr-title',
      'ftr-tag',
      'ftr-col',
      'ftr-head',
      'ftr-bot',
      'ftr-copy',
      'Thoughtful goods',
    ]) {
      expect(host.innerHTML).toContain(token)
    }
  })
})
