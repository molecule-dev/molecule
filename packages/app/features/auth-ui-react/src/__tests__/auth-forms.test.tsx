// @vitest-environment jsdom
/**
 * Behavior and composability tests for the auth page layout and forms in
 * `@molecule/app-auth-ui-react`: `AuthPageLayout`, `AuthFormField`,
 * `LoginForm`, `SignupForm`, `ForgotPasswordForm`, and `ResetPasswordForm`.
 *
 * @module
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockNavigate,
  mockLogin,
  mockSignup,
  mockRequestReset,
  mockConfirmReset,
  mockLoginState,
  mockSignupState,
  mockResetState,
} = vi.hoisted(() => ({
  mockNavigate: vi.fn(),
  mockLogin: vi.fn(),
  mockSignup: vi.fn(),
  mockRequestReset: vi.fn(),
  mockConfirmReset: vi.fn(),
  mockLoginState: { status: 'idle' as string },
  mockSignupState: { status: 'idle' as string },
  mockResetState: { requestStatus: 'idle' as string, confirmStatus: 'idle' as string },
}))

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => {
    const handler: ProxyHandler<Record<string, unknown>> = {
      get(_target, prop) {
        if (prop === 'cn') {
          return (...cls: unknown[]) =>
            cls
              .flat(Infinity)
              .map((c) => (typeof c === 'function' ? c() : c))
              .filter((c) => typeof c === 'string' && c.length > 0)
              .join(' ')
        }
        const token = String(prop)
        if (
          token === 'button' ||
          token === 'input' ||
          token === 'sp' ||
          token === 'flex' ||
          token === 'textSize'
        ) {
          return (..._args: unknown[]) => token
        }
        return token
      },
    }
    return new Proxy({}, handler)
  },
}))

vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>, opts?: { defaultValue?: string }) =>
      (opts?.defaultValue ?? key).replace(/\{\{(\w+)\}\}/g, (_, k: string) =>
        String(values?.[k] ?? ''),
      ),
  }),
  useNavigate: () => mockNavigate,
  useLogin: () => ({ status: mockLoginState.status, login: mockLogin }),
  useSignup: () => ({ status: mockSignupState.status, signup: mockSignup }),
  usePasswordReset: () => ({
    requestStatus: mockResetState.requestStatus,
    confirmStatus: mockResetState.confirmStatus,
    requestReset: mockRequestReset,
    confirmReset: mockConfirmReset,
  }),
}))

vi.mock('@molecule/app-icons', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getIcon: () => ({ paths: [{ d: 'M0 0' }], viewBox: '0 0 24 24' }),
}))

vi.mock('@molecule/app-react/link', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Link: ({
    to,
    children,
    className,
    'aria-label': ariaLabel,
  }: {
    to: string
    children?: ReactNode
    className?: string
    'aria-label'?: string
  }) => createElement('a', { href: to, className, 'aria-label': ariaLabel }, children),
}))

const {
  AuthFormField,
  AuthPageLayout,
  ForgotPasswordForm,
  LoginForm,
  ResetPasswordForm,
  SignupForm,
} = await import('../index.js')

beforeEach(() => {
  mockLoginState.status = 'idle'
  mockSignupState.status = 'idle'
  mockResetState.requestStatus = 'idle'
  mockResetState.confirmStatus = 'idle'
})

afterEach(() => {
  cleanup()
  mockNavigate.mockReset()
  mockLogin.mockReset()
  mockSignup.mockReset()
  mockRequestReset.mockReset()
  mockConfirmReset.mockReset()
})

describe('AuthPageLayout and AuthFormField', () => {
  it('renders heading as srOnly by default, visible when showHeading is true, plus children and className', () => {
    const { container, rerender } = render(
      <AuthPageLayout
        heading="Log in"
        subheading="Welcome back"
        className="outer-extra"
        wrapperClassName="inner-extra"
        dataMolId="auth-layout"
      >
        <AuthFormField className="field-extra">
          <span>Custom field</span>
        </AuthFormField>
      </AuthPageLayout>,
    )
    const section = container.querySelector('[data-mol-id="auth-layout"]')
    expect(section?.className).toContain('authPageBody')
    expect(section?.className).toContain('outer-extra')
    const h1 = screen.getByRole('heading', { level: 1, name: 'Log in' })
    expect(h1.className).toContain('srOnly')
    expect(h1.className).not.toContain('pageHeaderTitle')
    expect(screen.getByText('Welcome back')).toBeDefined()
    expect(screen.getByText('Custom field').parentElement?.className).toContain('authField')
    expect(screen.getByText('Custom field').parentElement?.className).toContain('field-extra')

    rerender(
      <AuthPageLayout heading="Page not found" showHeading dataMolId="auth-layout">
        <span>Body</span>
      </AuthPageLayout>,
    )
    const visibleH1 = screen.getByRole('heading', { level: 1, name: 'Page not found' })
    expect(visibleH1.className).toContain('pageHeaderTitle')
    expect(visibleH1.className).not.toContain('srOnly')
  })
})

describe('LoginForm', () => {
  it('submits email/password via useLogin, redirects, and renders children + className', async () => {
    mockLogin.mockResolvedValue({})
    const { container } = render(
      <LoginForm className="login-extra" redirectTo="/dashboard">
        <div data-testid="oauth-slot">OAuth</div>
      </LoginForm>,
    )
    const root = container.querySelector('[data-mol-id="login-form"]')
    expect(root?.className).toContain('login-extra')
    expect(screen.getByTestId('oauth-slot')).toBeDefined()
    expect(screen.getByRole('link', { name: 'Sign up' }).getAttribute('href')).toBe('/signup')
    expect(screen.getByRole('link', { name: 'Forgot password?' }).getAttribute('href')).toBe(
      '/forgot-password',
    )

    fireEvent.change(screen.getByLabelText('Email'), { target: { value: '  ada@example.com  ' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret123' } })
    fireEvent.click(screen.getByRole('button', { name: 'Log in' }))

    await waitFor(() => {
      expect(mockLogin).toHaveBeenCalledWith({
        email: 'ada@example.com',
        password: 'secret123',
      })
    })
    expect(mockNavigate).toHaveBeenCalledWith('/dashboard', { replace: true })
  })

  it('reveals 2FA input progressively on twoFactorRequired result and error challenge', async () => {
    mockLogin.mockResolvedValueOnce({ twoFactorRequired: true }).mockResolvedValueOnce({})
    render(<LoginForm identifierMode="username" redirectTo="/inbox" />)

    expect(screen.queryByLabelText(/Two-Factor Token/i)).toBeNull()
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'ada' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret123' } })
    fireEvent.click(screen.getByRole('button', { name: 'Log in' }))

    expect(await screen.findByLabelText(/Two-Factor Token/i)).toBeDefined()
    expect(screen.getByRole('alert').textContent).toBe('Token is required.')
    expect(mockNavigate).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText(/Two-Factor Token/i), { target: { value: '123456' } })
    fireEvent.click(screen.getByRole('button', { name: 'Log in' }))

    await waitFor(() => {
      expect(mockLogin).toHaveBeenLastCalledWith({
        email: 'ada',
        username: 'ada',
        password: 'secret123',
        twoFactorToken: '123456',
      })
    })
    expect(mockNavigate).toHaveBeenCalledWith('/inbox', { replace: true })
  })

  it('supports twoFactor="always", custom onSubmit, onSignUp/onForgotPassword, and formatError', async () => {
    const onSignUp = vi.fn()
    const onForgotPassword = vi.fn()
    const onSubmit = vi.fn().mockRejectedValue(new Error('Invalid credentials'))
    render(
      <LoginForm
        twoFactor="always"
        onSignUp={onSignUp}
        onForgotPassword={onForgotPassword}
        onSubmit={onSubmit}
        formatError={() => 'Formatted failure'}
        redirectTo={null}
      />,
    )
    expect(screen.getByLabelText(/Two-Factor Token/i)).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: 'Sign up' }))
    fireEvent.click(screen.getByRole('button', { name: 'Forgot password?' }))
    expect(onSignUp).toHaveBeenCalledOnce()
    expect(onForgotPassword).toHaveBeenCalledOnce()

    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'a@b.com' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'wrongpass' } })
    fireEvent.click(screen.getByRole('button', { name: 'Log in' }))

    expect(await screen.findByRole('alert')).toBeDefined()
    expect(screen.getByRole('alert').textContent).toBe('Formatted failure')
  })
})

describe('SignupForm', () => {
  it('renders Back link, hides password hint by default, composes children before buttons, and submits', async () => {
    mockSignup.mockResolvedValue({})
    const { container } = render(
      <SignupForm className="signup-extra" showName={false} identifierMode="username">
        <div data-testid="extra-plan">Plan selector</div>
      </SignupForm>,
    )
    const root = container.querySelector('[data-mol-id="signup-form"]')
    expect(root?.className).toContain('signup-extra')
    expect(screen.queryByLabelText(/^Name/i)).toBeNull()
    expect(screen.getByTestId('extra-plan')).toBeDefined()
    expect(screen.getByRole('link', { name: 'Go back' }).getAttribute('href')).toBe('/login')
    expect(screen.queryByText('Must be at least 8 characters')).toBeNull()

    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'grace' } })
    fireEvent.change(screen.getByLabelText(/Password/i), { target: { value: 'longenough1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign up' }))

    await waitFor(() => {
      expect(mockSignup).toHaveBeenCalledWith({
        email: 'grace',
        password: 'longenough1',
        name: undefined,
      })
    })
    expect(mockNavigate).toHaveBeenCalledWith('/', { replace: true })
  })

  it('renders password hint when showPasswordHint is enabled', () => {
    render(<SignupForm showPasswordHint minPasswordLength={12} />)
    expect(screen.getByText('Must be at least 12 characters')).toBeDefined()
  })
})

describe('ForgotPasswordForm', () => {
  it('submits reset request and preserves Back navigation before and after submit', async () => {
    mockRequestReset.mockResolvedValue(undefined)
    render(
      <ForgotPasswordForm
        identifierMode="username"
        identifierRequired={false}
        showContinue={false}
        className="forgot-extra"
      >
        <div data-testid="backup-email">Backup email</div>
      </ForgotPasswordForm>,
    )
    expect(screen.getByTestId('backup-email')).toBeDefined()
    expect(screen.getByRole('link', { name: 'Go back' }).getAttribute('href')).toBe('/login')

    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'alan' } })
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))

    expect(await screen.findByRole('status')).toBeDefined()
    expect(mockRequestReset).toHaveBeenCalledWith({ email: 'alan' })
    expect(screen.getByRole('link', { name: 'Go back' }).getAttribute('href')).toBe('/login')
    expect(screen.queryByRole('link', { name: /Continue/i })).toBeNull()
  })
})

describe('ResetPasswordForm', () => {
  it('submits confirmReset + login with twoFactorToken and supports completed state', async () => {
    mockConfirmReset.mockResolvedValue(undefined)
    mockLogin.mockResolvedValue({})
    render(
      <ResetPasswordForm
        identifierMode="username"
        defaultIdentifier="alan"
        showToken={false}
        initialToken="tok_123"
        twoFactor="always"
        redirectTo={null}
        className="reset-extra"
      >
        <div data-testid="reset-extra-child">Extra</div>
      </ResetPasswordForm>,
    )
    expect(screen.queryByLabelText(/Token/i)).not.toBeNull() // 2FA token field only
    expect(screen.queryByLabelText(/Password Reset Token/i)).toBeNull()
    expect(screen.getByTestId('reset-extra-child')).toBeDefined()
    expect(screen.getByRole('link', { name: 'Go back' }).getAttribute('href')).toBe('/login')

    fireEvent.change(screen.getByLabelText('Enter New Password'), {
      target: { value: 'newpassword123' },
    })
    fireEvent.change(screen.getByLabelText(/Two-Factor Token/i), { target: { value: '654321' } })
    fireEvent.click(screen.getByRole('button', { name: 'Set password & log in' }))

    expect(await screen.findByRole('status')).toBeDefined()
    expect(mockConfirmReset).toHaveBeenCalledWith({
      token: 'tok_123',
      password: 'newpassword123',
      twoFactorToken: '654321',
    })
    expect(mockLogin).toHaveBeenCalledWith({
      email: 'alan',
      username: 'alan',
      password: 'newpassword123',
      twoFactorToken: '654321',
    })
  })
})
