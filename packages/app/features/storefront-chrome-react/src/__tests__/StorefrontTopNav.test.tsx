import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () =>
    new Proxy(
      {},
      {
        get: (_t, p) =>
          p === 'cn'
            ? (...args: unknown[]) => args.filter(Boolean).join(' ')
            : (...args: unknown[]) => `mock-${String(p)}-${args.join('-')}`,
      },
    ),
}))

// Render router links as plain anchors so nothing needs a real router.
vi.mock('@molecule/app-react/link', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Link: ({
    children,
    to,
    ...rest
  }: { children?: unknown; to?: string } & Record<string, unknown>) =>
    createElement('a', { href: to, ...rest }, children as never),
}))

const { StorefrontAnnouncementBar } = await import('../StorefrontAnnouncementBar.js')
const { StorefrontFooter } = await import('../StorefrontFooter.js')
const {
  StorefrontFooterBottom,
  StorefrontFooterBrand,
  StorefrontFooterColumn,
  StorefrontFooterColumnHeading,
  StorefrontFooterColumns,
  StorefrontFooterCopyright,
  StorefrontFooterTagline,
  StorefrontFooterTitle,
} = await import('../StorefrontFooterParts.js')
const { StorefrontTopNav } = await import('../StorefrontTopNav.js')

afterEach(cleanup)

describe('StorefrontTopNav account/sign-in menu reachability', () => {
  it('renders the sign-in menu entry point WITHOUT a profileImageUrl (default avatar icon)', () => {
    const { container } = render(
      createElement(StorefrontTopNav, {
        brand: 'Bazaar',
        isAuthenticated: false,
        unauthedMenu: [
          { to: '/login', label: 'Sign in', dataMolId: 'nav-login' },
          { to: '/signup', label: 'Create account', dataMolId: 'nav-signup' },
        ],
      }),
    )

    const trigger = container.querySelector('[data-mol-id="profile-trigger-01"]')
    expect(trigger).not.toBeNull()
    // no avatar image, but a default avatar icon fallback is present
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('[data-icon="person"]')).not.toBeNull()

    // the menu is genuinely reachable: opening it reveals the sign-in links
    fireEvent.click(trigger as Element)
    expect(screen.getByText('Sign in')).toBeTruthy()
    expect(screen.getByText('Create account')).toBeTruthy()
  })

  it('falls back to initials when profileInitials is set and no image', () => {
    const { container } = render(
      createElement(StorefrontTopNav, {
        brand: 'B',
        isAuthenticated: true,
        profileInitials: 'JD',
        authedMenu: [{ to: '/settings', label: 'My Account' }],
      }),
    )

    expect(container.querySelector('[data-mol-id="profile-trigger-01"]')).not.toBeNull()
    expect(screen.getByText('JD')).toBeTruthy()
    expect(container.querySelector('img')).toBeNull()
  })

  it('still renders the avatar image when profileImageUrl is present', () => {
    const { container } = render(
      createElement(StorefrontTopNav, {
        brand: 'B',
        isAuthenticated: true,
        profileImageUrl: '/me.png',
        profileImageAlt: 'Me',
        authedMenu: [{ to: '/settings', label: 'My Account' }],
      }),
    )

    const img = container.querySelector('img')
    expect(img).not.toBeNull()
    expect(img?.getAttribute('src')).toBe('/me.png')
    // entry point is still present alongside the avatar
    expect(container.querySelector('[data-mol-id="profile-trigger-01"]')).not.toBeNull()
  })

  it('opens the authed account menu (My Account + Sign Out) when signed in', () => {
    const { container } = render(
      createElement(StorefrontTopNav, {
        brand: 'B',
        isAuthenticated: true,
        authedMenu: [{ to: '/settings', label: 'My Account' }],
        onSignOut: () => {},
      }),
    )

    fireEvent.click(container.querySelector('[data-mol-id="profile-trigger-01"]') as Element)
    expect(screen.getByText('My Account')).toBeTruthy()
    expect(container.querySelector('[data-mol-id="profile-link-signout"]')).not.toBeNull()
  })
})

describe('Storefront chrome composability', () => {
  it('renders StorefrontAnnouncementBar children and merges className', () => {
    const { container } = render(
      createElement(
        StorefrontAnnouncementBar,
        { className: 'ann-custom' },
        createElement('span', { 'data-ann-child': '' }, 'Custom promo'),
      ),
    )
    expect(container.firstElementChild?.getAttribute('class')).toContain('ann-custom')
    expect(container.querySelector('[data-ann-child]')?.textContent).toBe('Custom promo')
  })

  it('renders StorefrontTopNav children and merges className', () => {
    const { container } = render(
      createElement(
        StorefrontTopNav,
        { brand: 'Bazaar', isAuthenticated: false, className: 'nav-custom' },
        createElement('div', { 'data-nav-child': '' }, 'Quick search'),
      ),
    )
    expect(container.querySelector('header')?.getAttribute('class')).toContain('nav-custom')
    expect(container.querySelector('[data-nav-child]')?.textContent).toBe('Quick search')
  })

  it('renders StorefrontFooter children directly without requiring legacy props', () => {
    const { container } = render(
      createElement(
        StorefrontFooter,
        { className: 'ftr-custom' },
        createElement('div', { 'data-ftr-child': '' }, 'Custom footer'),
      ),
    )
    const footer = container.querySelector('footer')
    expect(footer?.getAttribute('class')).toContain('ftr-custom')
    expect(footer?.querySelector('[data-ftr-child]')?.textContent).toBe('Custom footer')
    expect(footer?.children.length).toBe(1)
  })

  it('renders StorefrontFooter compound sub-components with children and className', () => {
    const { container } = render(
      createElement(
        StorefrontFooter,
        { className: 'ftr-root' },
        createElement(
          StorefrontFooterColumns,
          { className: 'ftr-cols', dataMolId: 'cols' },
          createElement(
            StorefrontFooterBrand,
            { className: 'ftr-brand', dataMolId: 'brand' },
            createElement(
              StorefrontFooterTitle,
              { className: 'ftr-title', dataMolId: 'title' },
              'Bazaar',
            ),
            createElement(
              StorefrontFooterTagline,
              { className: 'ftr-tag', dataMolId: 'tag' },
              'Thoughtful goods',
            ),
          ),
          createElement(
            StorefrontFooterColumn,
            { className: 'ftr-col', dataMolId: 'col' },
            createElement(
              StorefrontFooterColumnHeading,
              { className: 'ftr-head', dataMolId: 'head' },
              'Shop',
            ),
          ),
        ),
        createElement(
          StorefrontFooterBottom,
          { className: 'ftr-bot', dataMolId: 'bot' },
          createElement(
            StorefrontFooterCopyright,
            { className: 'ftr-copy', dataMolId: 'copy' },
            '© Bazaar',
          ),
        ),
      ),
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
      expect(container.innerHTML).toContain(token)
    }
  })
})
