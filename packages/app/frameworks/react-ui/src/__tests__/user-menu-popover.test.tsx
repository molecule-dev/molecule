// @vitest-environment jsdom
/**
 * Render tests for the `UserMenuPopover` inline-popover account-menu
 * family: trigger toggles the panel, the panel renders identity +
 * children only while open, sign-out closes + logs out, and the popover
 * auto-dismisses on route change.
 *
 * @module
 */
import { fireEvent, render, screen } from '@testing-library/react'
import type { JSX } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

// A mutable location the mocked `useLocation` returns — tests advance it
// to simulate SPA navigation, then re-render.
const mockLocation = { pathname: '/', search: '', hash: '' }

// A mutable auth state the mocked `useAuth` returns.
const logout = vi.fn(() => Promise.resolve())
const mockAuth: { user: { name?: string; email?: string } | null } = {
  user: { name: 'Ada Lovelace', email: 'ada@example.com' },
}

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
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useLocation: () => ({ ...mockLocation }),
  useTranslation: () => ({
    t: (_key: string, _values: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  }),
  useAuth: () => ({ user: mockAuth.user, isAuthenticated: mockAuth.user !== null, logout }),
}))

const {
  UserMenuPopover,
  UserMenuPopoverTrigger,
  UserMenuPopoverPanel,
  UserMenuPopoverSignOut,
  useUserMenuPopoverClose,
} = await import('../components/UserMenuPopover.js')

afterEach(() => {
  mockLocation.pathname = '/'
  mockLocation.search = ''
  mockLocation.hash = ''
  mockAuth.user = { name: 'Ada Lovelace', email: 'ada@example.com' }
  logout.mockClear()
})

describe('UserMenuPopoverTrigger', () => {
  it('renders composed children and merges custom classes', () => {
    render(
      <UserMenuPopover>
        <UserMenuPopoverTrigger className="custom">
          <strong>Account</strong>
        </UserMenuPopoverTrigger>
        <UserMenuPopoverPanel>
          <UserMenuPopoverSignOut className="custom">
            <span>Log off</span>
          </UserMenuPopoverSignOut>
        </UserMenuPopoverPanel>
      </UserMenuPopover>,
    )
    const trigger = screen.getByRole('button', { name: 'Open user menu' })
    expect(trigger.textContent).toBe('Account')
    expect(trigger.classList.contains('custom')).toBe(true)
    expect(trigger.classList.contains('userMenuPopoverTrigger')).toBe(true)
    fireEvent.click(trigger)
    const signOut = screen.getByRole('button', { name: 'Log off' })
    expect(signOut.classList.contains('custom')).toBe(true)
    expect(signOut.classList.contains('userMenuPopoverSignOut')).toBe(true)
    fireEvent.click(signOut)
    expect(logout).toHaveBeenCalledOnce()
  })

  it('renders the initials, display name, and email and toggles the panel', () => {
    render(
      <UserMenuPopover>
        <UserMenuPopoverTrigger />
        <UserMenuPopoverPanel>
          <a href="/settings">Settings</a>
        </UserMenuPopoverPanel>
      </UserMenuPopover>,
    )
    // Trigger shows resolved identity; panel is closed initially.
    expect(screen.getByText('AL')).toBeDefined()
    expect(screen.getByText('Ada Lovelace')).toBeDefined()
    expect(screen.getByText('ada@example.com')).toBeDefined()
    expect(screen.queryByText('Settings')).toBeNull()
    // Open it.
    fireEvent.click(screen.getByRole('button', { name: 'Open user menu' }))
    expect(screen.getByText('Settings')).toBeDefined()
    // Toggle closed again.
    fireEvent.click(screen.getByRole('button', { name: 'Open user menu' }))
    expect(screen.queryByText('Settings')).toBeNull()
  })

  it('falls back to the guest label when there is no auth user', () => {
    mockAuth.user = null
    render(
      <UserMenuPopover guestName="Analyst">
        <UserMenuPopoverTrigger />
        <UserMenuPopoverPanel>x</UserMenuPopoverPanel>
      </UserMenuPopover>,
    )
    expect(screen.getByText('Analyst')).toBeDefined()
  })
})

describe('UserMenuPopoverPanel', () => {
  it('renders the identity header and nav children only while open', () => {
    render(
      <UserMenuPopover>
        <UserMenuPopoverTrigger />
        <UserMenuPopoverPanel>
          <a href="/settings">Settings</a>
          <UserMenuPopoverSignOut />
        </UserMenuPopoverPanel>
      </UserMenuPopover>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Open user menu' }))
    // The panel is a disclosure (a plain toggled region), not role="menu" —
    // it renders a header + a `<nav>` of arbitrary links, which is invalid
    // content for role="menu" (that role may contain ONLY menuitem
    // descendants). The nav landmark is still there, correctly labelled.
    expect(screen.getByRole('navigation', { name: 'Account menu' })).toBeDefined()
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.getByText('Settings')).toBeDefined()
    expect(screen.getByText('Sign out')).toBeDefined()
  })

  it('is linked to the trigger via aria-expanded + aria-controls (not aria-haspopup="menu")', () => {
    render(
      <UserMenuPopover>
        <UserMenuPopoverTrigger />
        <UserMenuPopoverPanel>
          <a href="/settings">Settings</a>
        </UserMenuPopoverPanel>
      </UserMenuPopover>,
    )
    const trigger = screen.getByRole('button', { name: 'Open user menu' })
    expect(trigger.getAttribute('aria-haspopup')).toBeNull()
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    const controlsId = trigger.getAttribute('aria-controls')
    expect(controlsId).toBeTruthy()

    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    // The referenced id resolves to the actual rendered panel.
    expect(document.getElementById(controlsId as string)).toBe(
      screen.getByRole('navigation', { name: 'Account menu' }).parentElement,
    )
  })
})

describe('UserMenuPopoverSignOut', () => {
  it('closes the panel and calls auth.logout', async () => {
    render(
      <UserMenuPopover>
        <UserMenuPopoverTrigger />
        <UserMenuPopoverPanel>
          <UserMenuPopoverSignOut />
        </UserMenuPopoverPanel>
      </UserMenuPopover>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Open user menu' }))
    fireEvent.click(screen.getByText('Sign out'))
    expect(logout).toHaveBeenCalledOnce()
    expect(screen.queryByText('Sign out')).toBeNull()
  })

  it('renders nothing when signed out', () => {
    mockAuth.user = null
    render(
      <UserMenuPopover>
        <UserMenuPopoverTrigger />
        <UserMenuPopoverPanel>
          <UserMenuPopoverSignOut />
        </UserMenuPopoverPanel>
      </UserMenuPopover>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Open user menu' }))
    expect(screen.queryByText('Sign out')).toBeNull()
  })
})

describe('UserMenuPopover — close on route change', () => {
  it('dismisses the open panel when the route changes', () => {
    const { rerender } = render(
      <UserMenuPopover>
        <UserMenuPopoverTrigger />
        <UserMenuPopoverPanel>
          <a href="/settings">Settings</a>
        </UserMenuPopoverPanel>
      </UserMenuPopover>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Open user menu' }))
    expect(screen.getByText('Settings')).toBeDefined()
    mockLocation.pathname = '/dashboard'
    rerender(
      <UserMenuPopover>
        <UserMenuPopoverTrigger />
        <UserMenuPopoverPanel>
          <a href="/settings">Settings</a>
        </UserMenuPopoverPanel>
      </UserMenuPopover>,
    )
    expect(screen.queryByText('Settings')).toBeNull()
  })
})

describe('useUserMenuPopoverClose', () => {
  it('lets a nav child close the popover', () => {
    /** A nav child that closes the popover when clicked. */
    function ClosingLink(): JSX.Element {
      const close = useUserMenuPopoverClose()
      return (
        <button type="button" onClick={close}>
          go
        </button>
      )
    }
    render(
      <UserMenuPopover>
        <UserMenuPopoverTrigger />
        <UserMenuPopoverPanel>
          <ClosingLink />
        </UserMenuPopoverPanel>
      </UserMenuPopover>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Open user menu' }))
    expect(screen.getByText('go')).toBeDefined()
    fireEvent.click(screen.getByText('go'))
    expect(screen.queryByText('go')).toBeNull()
  })
})
