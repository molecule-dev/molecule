// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { AuthSection } from '../AuthSection.js'
import { LogOutDeleteSection } from '../LogOutDeleteSection.js'
import { SettingsContainer } from '../SettingsContainer.js'

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), delete: vi.fn() }))
const authState = vi.hoisted(() => ({
  user: { id: 'user-1' } as { id: string; oauthServer?: string } | null,
  logout: vi.fn(),
}))
vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAuth: () => authState,
  useNavigate: () => vi.fn(),
  useChangePassword: () => ({
    status: 'idle',
    error: null,
    changePassword: vi.fn(),
    reset: vi.fn(),
  }),
  useHttpClient: () => http,
  useTranslation: () => ({
    t: (key: string, _values?: unknown, options?: { defaultValue?: string }) =>
      options?.defaultValue ?? key,
  }),
}))
vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () =>
    new Proxy({} as Record<string, unknown>, {
      get: (_target, prop) => (prop === 'cn' ? () => '' : () => ''),
    }),
}))
vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Alert: ({ children }: { children?: ReactNode }) => <div role="alert">{children}</div>,
  Button: ({
    children,
    color,
    onClick,
  }: {
    children?: ReactNode
    color?: string
    onClick?: () => void
  }) => (
    <button type="button" data-color={color} onClick={onClick}>
      {children}
    </button>
  ),
  Flex: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Input: () => <input />,
  Modal: ({ open, children }: { open: boolean; children?: ReactNode }) =>
    open ? <div>{children}</div> : null,
}))

afterEach(() => {
  cleanup()
  authState.user = { id: 'user-1' }
  vi.resetAllMocks()
})

// An API without a two-factor provider serves no `verify-two-factor` route, so a scaffold
// without one renders the section with `twoFactor={false}`: an Enable button there only 404s.
describe('AuthSection two-factor row', () => {
  it('shows the row and reads the 2FA status by default', async () => {
    http.get.mockResolvedValue({ data: { props: { twoFactorEnabled: true } } })
    render(<AuthSection />)
    expect(screen.getByText('Two-factor authentication')).toBeTruthy()
    await waitFor(() => expect(screen.getByText('Disable')).toBeTruthy())
    expect(http.get).toHaveBeenCalledWith('/api/users/me')
  })

  it('shows only the password change when twoFactor is false', () => {
    render(<AuthSection twoFactor={false} />)
    expect(screen.getByText('Change password')).toBeTruthy()
    expect(screen.queryByText('Two-factor authentication')).toBeNull()
    expect(screen.queryByText('Enable')).toBeNull()
    expect(http.get).not.toHaveBeenCalled()
  })

  it('renders nothing and makes no status request when signed out', () => {
    authState.user = null
    const { container } = render(<AuthSection />)
    expect(container.innerHTML).toBe('')
    expect(http.get).not.toHaveBeenCalled()
  })

  it('hides LogOutDeleteSection when signed out', () => {
    authState.user = null
    render(
      <SettingsContainer onClose={vi.fn()}>
        <LogOutDeleteSection />
      </SettingsContainer>,
    )
    expect(screen.queryByText('Sign out')).toBeNull()
    expect(screen.queryByText('Delete account')).toBeNull()
  })

  it('styles Sign out as primary and Delete account as error', () => {
    render(
      <SettingsContainer onClose={vi.fn()}>
        <LogOutDeleteSection />
      </SettingsContainer>,
    )
    expect(screen.getByRole('button', { name: 'Sign out' }).getAttribute('data-color')).toBe(
      'primary',
    )
    expect(screen.getByRole('button', { name: 'Delete account' }).getAttribute('data-color')).toBe(
      'error',
    )
  })
})
