/**
 * finishAuth resilience — the post-signup "didn't log me in" regression.
 *
 * Cookie-session APIs (the `@molecule/api-resource-user` model) issue no refresh
 * token, so `refresh()` could reject right after a SUCCESSFUL signup/login.
 * finishAuth must still run `onAuthenticated` + close when the client session
 * is already established, and only treat the failure as fatal when there is
 * genuinely no session.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { AuthModal } from '../AuthModal.js'

const refreshMock = vi.fn()
const isAuthenticatedMock = vi.fn()
const loginMock = vi.fn()
const signupMock = vi.fn()

vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAuth: () => ({ refresh: refreshMock }),
  useAuthClient: () => ({
    isAuthenticated: isAuthenticatedMock,
    getUser: () => ({ email: 'new@example.com' }),
  }),
  useLogin: () => ({ status: 'idle', error: null, login: loginMock }),
  useSignup: () => ({ status: 'idle', error: null, signup: signupMock }),
  useI18nError: (error: unknown) => (error ? String(error) : null),
  useOAuth: () => ({ providers: [], loginViaPopup: vi.fn() }),
  // AuthModal reads `t` from `useTranslation()` (it must re-render on locale
  // switches). The stub mirrors the real provider's contract for the parts the
  // modal uses: the `defaultValue` with `{{name}}` placeholders interpolated
  // from `values` — the same interpolation `app-i18n`'s provider applies to a
  // missing key's fallback, so a `{{who}}` default renders the real value.
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>, options?: { defaultValue?: string }) => {
      const text = options?.defaultValue ?? key
      return text.replace(/\{\{(\w+)\}\}/g, (whole, name: string) =>
        values && name in values ? String(values[name]) : whole,
      )
    },
  }),
}))

vi.mock('@molecule/app-auth-shell-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAuthFormState: () => ({
    fields: { email: 'new@example.com' },
    setField: vi.fn(),
    clear: vi.fn(),
  }),
}))

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  // Any cm.* access yields a callable that stringifies to '' — covers both
  // `cm.textMuted` (string usage) and `cm.button({...})` / `cm.cn(...)` (calls).
  getClassMap: () =>
    new Proxy(
      {},
      {
        get: () => Object.assign(() => '', { toString: () => '' }),
      },
    ),
}))

vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Modal: ({ open, children }: { open: boolean; children?: React.ReactNode }) =>
    open ? <div>{children}</div> : null,
  Alert: ({ children }: { children?: React.ReactNode }) => <div role="alert">{children}</div>,
  Icon: () => null,
  Button: ({
    children,
    type,
    disabled,
  }: {
    children?: React.ReactNode
    type?: 'button' | 'submit'
    disabled?: boolean
  }) => (
    <button type={type} disabled={disabled}>
      {children}
    </button>
  ),
}))

vi.mock('@molecule/app-oauth-buttons-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  OAuthButtons: () => null,
  OAuthDivider: () => null,
}))

/** Renders the modal in signup mode and submits the form. */
function renderAndSubmit(): {
  onClose: ReturnType<typeof vi.fn>
  onAuthenticated: ReturnType<typeof vi.fn>
} {
  const onClose = vi.fn()
  const onAuthenticated = vi.fn()
  const { container } = render(
    <AuthModal
      open
      onClose={onClose}
      initialMode="signup"
      oauthConfig={{}}
      onAuthenticated={onAuthenticated}
    />,
  )
  const form = container.querySelector('form') as HTMLFormElement
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  return { onClose, onAuthenticated }
}

describe('AuthModal finishAuth', () => {
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('completes (onAuthenticated + close) when refresh() rejects but the session is established', async () => {
    signupMock.mockResolvedValue({ user: { id: 'u1' } })
    refreshMock.mockRejectedValue(new Error('No refresh token available'))
    isAuthenticatedMock.mockReturnValue(true)

    const { onClose, onAuthenticated } = renderAndSubmit()

    await waitFor(() => expect(onClose).toHaveBeenCalled(), { timeout: 3000 })
    expect(signupMock).toHaveBeenCalled()
    expect(onAuthenticated).toHaveBeenCalled()
  })

  it('shows a brief "Signed up!" confirmation, then closes', async () => {
    signupMock.mockResolvedValue({ user: { id: 'u1' } })
    refreshMock.mockResolvedValue({ user: { id: 'u1' } })
    isAuthenticatedMock.mockReturnValue(true)

    const { onClose, onAuthenticated } = renderAndSubmit()

    // The confirmation replaces the form BEFORE the modal closes, and names
    // the account that just authenticated.
    await waitFor(() => expect(screen.getByText('Signed up!')).toBeTruthy())
    expect(screen.getByText('Logged in as new@example.com')).toBeTruthy()
    expect(onClose).not.toHaveBeenCalled()

    await waitFor(() => expect(onClose).toHaveBeenCalled(), { timeout: 3000 })
    expect(onAuthenticated).toHaveBeenCalled()
  })

  it('does NOT close or run onAuthenticated when refresh() rejects and no session exists', async () => {
    signupMock.mockResolvedValue({ user: { id: 'u1' } })
    refreshMock.mockRejectedValue(new Error('No refresh token available'))
    isAuthenticatedMock.mockReturnValue(false)

    const { onClose, onAuthenticated } = renderAndSubmit()

    // Give the async submit handler a tick to settle.
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(onClose).not.toHaveBeenCalled()
    expect(onAuthenticated).not.toHaveBeenCalled()
  })

  it('forwards twoFactorToken on login submit', async () => {
    loginMock.mockResolvedValue({ user: { id: 'u1' } })
    refreshMock.mockResolvedValue({ user: { id: 'u1' } })
    isAuthenticatedMock.mockReturnValue(true)
    const onClose = vi.fn()
    const { container } = render(
      <AuthModal open onClose={onClose} initialMode="login" oauthConfig={{}} />,
    )
    const tfInput = container.querySelector('[data-mol-id="auth-modal-2fa"]') as HTMLInputElement
    fireEvent.change(tfInput, { target: { value: ' 123456 ' } })
    const form = container.querySelector('form') as HTMLFormElement
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))

    await waitFor(() =>
      expect(loginMock).toHaveBeenCalledWith({
        email: 'new@example.com',
        password: '',
        twoFactorToken: '123456',
      }),
    )
  })

  it('keeps the modal open and shows an alert when login requires two-factor verification', async () => {
    loginMock.mockResolvedValue({ twoFactorRequired: true })
    const onClose = vi.fn()
    const onAuthenticated = vi.fn()
    const { container } = render(
      <AuthModal
        open
        onClose={onClose}
        initialMode="login"
        oauthConfig={{}}
        onAuthenticated={onAuthenticated}
      />,
    )
    const form = container.querySelector('form') as HTMLFormElement
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))

    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
    expect(screen.getByRole('alert').textContent).toContain('Token is required')
    expect(refreshMock).not.toHaveBeenCalled()
    expect(onAuthenticated).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })
})
