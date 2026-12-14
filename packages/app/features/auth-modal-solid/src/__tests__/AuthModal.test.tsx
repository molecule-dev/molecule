// @vitest-environment jsdom
/**
 * finishAuth resilience — the post-signup "didn't log me in" regression.
 *
 * Port of `@molecule/app-auth-modal-react/src/__tests__/AuthModal.test.tsx`:
 * cookie-session APIs (the `@molecule/api-resource-user` model) issue no refresh
 * token, so `refresh()` could reject right after a SUCCESSFUL signup/login.
 * finishAuth must still run `onAuthenticated` + close when the client session
 * is already established, and only treat the failure as fatal when there is
 * genuinely no session.
 *
 * @module
 */

import type { JSX } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { AuthModal } from '../AuthModal.jsx'

const refreshMock = vi.fn()
const isAuthenticatedMock = vi.fn()
const loginMock = vi.fn()
const signupMock = vi.fn()
const clearMock = vi.fn()

vi.mock('@molecule/app-solid', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAuth: () => ({ refresh: refreshMock }),
  useAuthClient: () => ({
    isAuthenticated: isAuthenticatedMock,
    getUser: () => ({ email: 'new@example.com' }),
  }),
  useLogin: () => ({ status: () => 'idle', error: () => null, login: loginMock }),
  useSignup: () => ({ status: () => 'idle', error: () => null, signup: signupMock }),
  useI18nError: (error: unknown) => {
    const read = (): unknown => (typeof error === 'function' ? (error as () => unknown)() : error)
    return () => {
      const current = read()
      return current ? String((current as Error).message) : null
    }
  },
  useOAuth: () => ({ providers: [], loginViaPopup: vi.fn() }),
  // AuthModal reads `t` from `useTranslation()` (it must re-render on locale
  // switches). The stub mirrors the real provider's contract for the parts the
  // modal uses: the `defaultValue` with `{{name}}` placeholders interpolated
  // from `values` — the same interpolation `app-i18n`'s provider applies to a
  // missing key's fallback, so a `{{who}}` default renders the real value.
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>, options?: { defaultValue?: string }) => {
      const text = options?.defaultValue ?? key
      return text.replace(/\{\{(\w+)\}\}/g, (whole: string, name: string) =>
        values && name in values ? String(values[name]) : whole,
      )
    },
  }),
}))

vi.mock('@molecule/app-auth-shell-solid', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAuthFormState: () => ({
    fields: () => ({ email: 'new@example.com' }),
    setField: vi.fn(),
    clear: clearMock,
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

vi.mock('@molecule/app-ui-solid', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Modal: (props: { open: boolean; children?: JSX.Element }) => (
    <div>{props.open ? props.children : null}</div>
  ),
  Icon: () => null,
  Button: (props: {
    type?: 'button' | 'submit' | 'reset' | 'menu'
    disabled?: boolean
    children?: JSX.Element
    style?: JSX.CSSProperties
  }) => (
    <button type={props.type} disabled={props.disabled}>
      {props.children}
    </button>
  ),
}))

vi.mock('@molecule/app-oauth-buttons-solid', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  OAuthButtons: () => null,
  OAuthDivider: () => null,
}))

/** Renders the modal in signup mode and submits the form. */
async function renderAndSubmit(): Promise<{
  onClose: ReturnType<typeof vi.fn>
  onAuthenticated: ReturnType<typeof vi.fn>
}> {
  const onClose = vi.fn()
  const onAuthenticated = vi.fn()
  const container = document.body.appendChild(document.createElement('div'))
  const dispose = render(
    () => (
      <AuthModal
        open
        onClose={onClose}
        initialMode="signup"
        oauthConfig={{}}
        onAuthenticated={onAuthenticated}
      />
    ),
    container,
  )
  void dispose
  const form = container.querySelector('form') as HTMLFormElement
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  return { onClose, onAuthenticated }
}

describe('AuthModal finishAuth', () => {
  afterEach(() => {
    document.body.replaceChildren()
    vi.clearAllMocks()
  })

  it('completes (onAuthenticated + close) when refresh() rejects but the session is established', async () => {
    signupMock.mockResolvedValue({ user: { id: 'u1' } })
    refreshMock.mockRejectedValue(new Error('No refresh token available'))
    isAuthenticatedMock.mockReturnValue(true)

    const { onClose, onAuthenticated } = await renderAndSubmit()

    await vi.waitFor(() => expect(onClose).toHaveBeenCalled(), { timeout: 3000 })
    expect(signupMock).toHaveBeenCalled()
    expect(onAuthenticated).toHaveBeenCalled()
  })

  it('shows a brief "Signed up!" confirmation, then closes', async () => {
    signupMock.mockResolvedValue({ user: { id: 'u1' } })
    refreshMock.mockResolvedValue({ user: { id: 'u1' } })
    isAuthenticatedMock.mockReturnValue(true)

    const { onClose, onAuthenticated } = await renderAndSubmit()
    const text = (): string => document.body.textContent ?? ''

    // The confirmation replaces the form BEFORE the modal closes, and names
    // the account that just authenticated.
    await vi.waitFor(() => expect(text()).toContain('Signed up!'))
    expect(text()).toContain('Logged in as new@example.com')
    expect(onClose).not.toHaveBeenCalled()

    await vi.waitFor(() => expect(onClose).toHaveBeenCalled(), { timeout: 3000 })
    expect(onAuthenticated).toHaveBeenCalled()
    // clear() ran with the successful auth, so no credentials linger.
    expect(clearMock).toHaveBeenCalled()
  })

  it('does NOT close or run onAuthenticated when refresh() rejects and no session exists', async () => {
    signupMock.mockResolvedValue({ user: { id: 'u1' } })
    refreshMock.mockRejectedValue(new Error('No refresh token available'))
    isAuthenticatedMock.mockReturnValue(false)

    const { onClose, onAuthenticated } = await renderAndSubmit()

    // Give the async submit handler a tick to settle.
    await vi.waitFor(() => expect(refreshMock).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(onClose).not.toHaveBeenCalled()
    expect(onAuthenticated).not.toHaveBeenCalled()
  })

  it('forwards twoFactorToken on login submit', async () => {
    loginMock.mockResolvedValue({ user: { id: 'u1' } })
    refreshMock.mockResolvedValue({ user: { id: 'u1' } })
    isAuthenticatedMock.mockReturnValue(true)
    const container = document.body.appendChild(document.createElement('div'))
    const dispose = render(
      () => <AuthModal open onClose={vi.fn()} initialMode="login" oauthConfig={{}} />,
      container,
    )
    const tfInput = container.querySelector('[data-mol-id="auth-modal-2fa"]') as HTMLInputElement
    tfInput.value = ' 123456 '
    tfInput.dispatchEvent(new Event('input', { bubbles: true }))
    const form = container.querySelector('form') as HTMLFormElement
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))

    await vi.waitFor(() =>
      expect(loginMock).toHaveBeenCalledWith({
        email: 'new@example.com',
        password: '',
        twoFactorToken: '123456',
      }),
    )
    dispose()
  })

  it('keeps the modal open and shows an alert when login requires two-factor verification', async () => {
    loginMock.mockResolvedValue({ twoFactorRequired: true })
    const onClose = vi.fn()
    const onAuthenticated = vi.fn()
    const container = document.body.appendChild(document.createElement('div'))
    const dispose = render(
      () => (
        <AuthModal
          open
          onClose={onClose}
          initialMode="login"
          oauthConfig={{}}
          onAuthenticated={onAuthenticated}
        />
      ),
      container,
    )
    const form = container.querySelector('form') as HTMLFormElement
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))

    await vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull())
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Token is required')
    expect(refreshMock).not.toHaveBeenCalled()
    expect(onAuthenticated).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    dispose()
  })
})
