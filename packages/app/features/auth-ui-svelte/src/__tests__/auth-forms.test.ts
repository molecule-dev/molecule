// @vitest-environment jsdom
/**
 * Behavior and composability tests for the auth page layout and forms in
 * `@molecule/app-auth-ui-svelte`: `AuthPageLayout`, `AuthFormField`,
 * `LoginForm`, `SignupForm`, `ForgotPasswordForm`, and `ResetPasswordForm`.
 *
 * @module
 */

import { type Component, createRawSnippet, flushSync, mount, unmount } from 'svelte'
import { writable } from 'svelte/store'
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

vi.mock('@molecule/app-svelte', async (importOriginal) => {
  const { default: Link } = await import('./LinkStub.svelte')
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    Link,
    useTranslation: () => ({
      t: (key: string, values?: Record<string, unknown>, opts?: { defaultValue?: string }) =>
        (opts?.defaultValue ?? key).replace(/\{\{(\w+)\}\}/g, (_, k: string) =>
          String(values?.[k] ?? ''),
        ),
    }),
    useNavigate: () => mockNavigate,
    useLogin: () => ({ status: writable(mockLoginState.status), login: mockLogin }),
    useSignup: () => ({ status: writable(mockSignupState.status), signup: mockSignup }),
    usePasswordReset: () => ({
      requestStatus: writable(mockResetState.requestStatus),
      confirmStatus: writable(mockResetState.confirmStatus),
      requestReset: mockRequestReset,
      confirmReset: mockConfirmReset,
    }),
  }
})

vi.mock('@molecule/app-icons', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getIcon: () => ({ paths: [{ d: 'M0 0' }], viewBox: '0 0 24 24' }),
}))

const { ForgotPasswordForm, LoginForm, ResetPasswordForm, SignupForm } = await import('../index.js')
const { default: AuthLayoutHost } = await import('./AuthLayoutHost.svelte')

const mounted: Array<ReturnType<typeof mount>> = []

/** Mounts a Svelte component into a fresh container attached to `document.body`. */
function renderComponent(
  component: Component<Record<string, unknown>>,
  props: Record<string, unknown> = {},
): HTMLElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  mounted.push(mount(component, { target: container, props }))
  flushSync()
  return container
}

/** Finds an input associated with a label matching `pattern`. */
function getInputByLabel(container: HTMLElement, pattern: string | RegExp): HTMLInputElement {
  const labels = Array.from(container.querySelectorAll('label'))
  const match = labels.find((label) => {
    const text = label.textContent?.trim() ?? ''
    return typeof pattern === 'string' ? text === pattern : pattern.test(text)
  })
  if (!match) throw new Error(`No label matching ${String(pattern)}`)
  const forId = match.getAttribute('for')
  const input = forId
    ? container.querySelector<HTMLInputElement>(`#${CSS.escape(forId)}`)
    : match.querySelector<HTMLInputElement>('input')
  if (!input) throw new Error(`No input for label ${String(pattern)}`)
  return input
}

/** Sets an input's value and dispatches an `input` event. */
function setInputValue(input: HTMLInputElement, value: string): void {
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
  flushSync()
}

/** Finds a button or link by visible text or aria-label. */
function getControl(
  container: HTMLElement,
  tag: 'button' | 'a',
  pattern: string | RegExp,
): HTMLElement {
  const elements = Array.from(container.querySelectorAll<HTMLElement>(tag))
  const found = elements.find((el) => {
    const label = (el.getAttribute('aria-label') || el.textContent || '').trim()
    return typeof pattern === 'string' ? label === pattern : pattern.test(label)
  })
  if (!found) throw new Error(`No <${tag}> matching ${String(pattern)}`)
  return found
}

/** Submits the first `<form>` inside `container`. */
function submitForm(container: HTMLElement): void {
  const submitButton = container.querySelector<HTMLButtonElement>('button[type="submit"]')
  if (!submitButton) throw new Error('No submit button found')
  submitButton.click()
  flushSync()
}

const raw = (markup: string) => createRawSnippet(() => ({ render: () => markup }))

beforeEach(() => {
  mockLoginState.status = 'idle'
  mockSignupState.status = 'idle'
  mockResetState.requestStatus = 'idle'
  mockResetState.confirmStatus = 'idle'
})

afterEach(async () => {
  for (const instance of mounted.splice(0)) await unmount(instance)
  document.body.innerHTML = ''
  mockNavigate.mockReset()
  mockLogin.mockReset()
  mockSignup.mockReset()
  mockRequestReset.mockReset()
  mockConfirmReset.mockReset()
})

describe('AuthPageLayout and AuthFormField', () => {
  it('renders heading as srOnly by default, visible when showHeading is true, plus children and className', () => {
    const container = renderComponent(AuthLayoutHost as Component<Record<string, unknown>>, {
      heading: 'Log in',
      subheading: 'Welcome back',
      className: 'outer-extra',
      wrapperClassName: 'inner-extra',
      dataMolId: 'auth-layout',
    })
    const section = container.querySelector('[data-mol-id="auth-layout"]')
    expect(section?.className).toContain('authPageBody')
    expect(section?.className).toContain('outer-extra')
    const h1 = container.querySelector('h1')
    expect(h1?.textContent?.trim()).toBe('Log in')
    expect(h1?.className).toContain('srOnly')
    expect(h1?.className).not.toContain('pageHeaderTitle')
    expect(container.textContent).toContain('Welcome back')
    const customSpan = container.querySelector('span')
    expect(customSpan?.textContent).toBe('Custom field')
    expect(customSpan?.parentElement?.className).toContain('authField')
    expect(customSpan?.parentElement?.className).toContain('field-extra')

    const visibleContainer = renderComponent(AuthLayoutHost as Component<Record<string, unknown>>, {
      heading: 'Page not found',
      showHeading: true,
      dataMolId: 'auth-layout-visible',
    })
    const visibleH1 = visibleContainer.querySelector('h1')
    expect(visibleH1?.textContent?.trim()).toBe('Page not found')
    expect(visibleH1?.className).toContain('pageHeaderTitle')
    expect(visibleH1?.className).not.toContain('srOnly')
  })
})

describe('LoginForm', () => {
  it('submits email/password via useLogin, redirects, and renders children + className', async () => {
    mockLogin.mockResolvedValue({})
    const container = renderComponent(LoginForm as Component<Record<string, unknown>>, {
      className: 'login-extra',
      redirectTo: '/dashboard',
      children: raw('<div data-testid="oauth-slot">OAuth</div>'),
    })
    const root = container.querySelector('[data-mol-id="login-form"]')
    expect(root?.className).toContain('login-extra')
    expect(container.querySelector('[data-testid="oauth-slot"]')).not.toBeNull()
    expect(getControl(container, 'a', 'Sign up').getAttribute('href')).toBe('/signup')
    expect(getControl(container, 'a', 'Forgot password?').getAttribute('href')).toBe(
      '/forgot-password',
    )

    setInputValue(getInputByLabel(container, 'Email'), '  ada@example.com  ')
    setInputValue(getInputByLabel(container, 'Password'), 'secret123')
    submitForm(container)

    await vi.waitFor(() => {
      expect(mockLogin).toHaveBeenCalledWith({
        email: 'ada@example.com',
        password: 'secret123',
      })
      expect(mockNavigate).toHaveBeenCalledWith('/dashboard', { replace: true })
    })
  })

  it('reveals 2FA input progressively on twoFactorRequired result and error challenge', async () => {
    mockLogin.mockResolvedValueOnce({ twoFactorRequired: true }).mockResolvedValueOnce({})
    const container = renderComponent(LoginForm as Component<Record<string, unknown>>, {
      identifierMode: 'username',
      redirectTo: '/inbox',
    })

    expect(container.querySelector('#login-two-factor')).toBeNull()
    setInputValue(getInputByLabel(container, 'Username'), 'ada')
    setInputValue(getInputByLabel(container, 'Password'), 'secret123')
    submitForm(container)

    await vi.waitFor(() => {
      expect(container.querySelector('#login-two-factor')).not.toBeNull()
    })
    expect(container.querySelector('[role="alert"]')?.textContent?.trim()).toBe(
      'Token is required.',
    )
    expect(mockNavigate).not.toHaveBeenCalled()

    setInputValue(getInputByLabel(container, /Two-Factor Token/i), '123456')
    submitForm(container)

    await vi.waitFor(() => {
      expect(mockLogin).toHaveBeenLastCalledWith({
        email: 'ada',
        username: 'ada',
        password: 'secret123',
        twoFactorToken: '123456',
      })
      expect(mockNavigate).toHaveBeenCalledWith('/inbox', { replace: true })
    })
  })

  it('supports twoFactor="always", custom onSubmit, onSignUp/onForgotPassword, and formatError', async () => {
    const onSignUp = vi.fn()
    const onForgotPassword = vi.fn()
    const onSubmit = vi.fn().mockRejectedValue(new Error('Invalid credentials'))
    const container = renderComponent(LoginForm as Component<Record<string, unknown>>, {
      twoFactor: 'always',
      onSignUp,
      onForgotPassword,
      onSubmit,
      formatError: () => 'Formatted failure',
      redirectTo: null,
    })
    expect(container.querySelector('#login-two-factor')).not.toBeNull()
    getControl(container, 'button', 'Sign up').click()
    getControl(container, 'button', 'Forgot password?').click()
    expect(onSignUp).toHaveBeenCalledOnce()
    expect(onForgotPassword).toHaveBeenCalledOnce()

    setInputValue(getInputByLabel(container, 'Email'), 'a@b.com')
    setInputValue(getInputByLabel(container, 'Password'), 'wrongpass')
    submitForm(container)

    await vi.waitFor(() => {
      expect(container.querySelector('[role="alert"]')?.textContent?.trim()).toBe(
        'Formatted failure',
      )
    })
  })
})

describe('SignupForm', () => {
  it('renders Back link, hides password hint by default, composes children before buttons, and submits', async () => {
    mockSignup.mockResolvedValue({})
    const container = renderComponent(SignupForm as Component<Record<string, unknown>>, {
      className: 'signup-extra',
      showName: false,
      identifierMode: 'username',
      children: raw('<div data-testid="extra-plan">Plan selector</div>'),
    })
    const root = container.querySelector('[data-mol-id="signup-form"]')
    expect(root?.className).toContain('signup-extra')
    expect(container.querySelector('#signup-name')).toBeNull()
    expect(container.querySelector('[data-testid="extra-plan"]')).not.toBeNull()
    expect(getControl(container, 'a', 'Go back').getAttribute('href')).toBe('/login')
    expect(container.textContent).not.toContain('Must be at least 8 characters')

    setInputValue(getInputByLabel(container, 'Username'), 'grace')
    setInputValue(getInputByLabel(container, /Password/i), 'longenough1')
    submitForm(container)

    await vi.waitFor(() => {
      expect(mockSignup).toHaveBeenCalledWith({
        email: 'grace',
        password: 'longenough1',
        name: undefined,
      })
      expect(mockNavigate).toHaveBeenCalledWith('/', { replace: true })
    })
  })

  it('renders password hint when showPasswordHint is enabled', () => {
    const container = renderComponent(SignupForm as Component<Record<string, unknown>>, {
      showPasswordHint: true,
      minPasswordLength: 12,
    })
    expect(container.textContent).toContain('Must be at least 12 characters')
  })
})

describe('ForgotPasswordForm', () => {
  it('submits reset request and preserves Back navigation before and after submit', async () => {
    mockRequestReset.mockResolvedValue(undefined)
    const container = renderComponent(ForgotPasswordForm as Component<Record<string, unknown>>, {
      identifierMode: 'username',
      identifierRequired: false,
      showContinue: false,
      className: 'forgot-extra',
      children: raw('<div data-testid="backup-email">Backup email</div>'),
    })
    expect(container.querySelector('[data-testid="backup-email"]')).not.toBeNull()
    expect(getControl(container, 'a', 'Go back').getAttribute('href')).toBe('/login')

    setInputValue(getInputByLabel(container, 'Username'), 'alan')
    submitForm(container)

    await vi.waitFor(() => {
      expect(container.querySelector('[role="status"]')).not.toBeNull()
    })
    expect(mockRequestReset).toHaveBeenCalledWith({ email: 'alan' })
    expect(getControl(container, 'a', 'Go back').getAttribute('href')).toBe('/login')
    expect(container.querySelector('a[href="/reset-password"]')).toBeNull()
  })
})

describe('ResetPasswordForm', () => {
  it('submits confirmReset + login with twoFactorToken and supports completed state', async () => {
    mockConfirmReset.mockResolvedValue(undefined)
    mockLogin.mockResolvedValue({})
    const container = renderComponent(ResetPasswordForm as Component<Record<string, unknown>>, {
      identifierMode: 'username',
      defaultIdentifier: 'alan',
      showToken: false,
      initialToken: 'tok_123',
      twoFactor: 'always',
      redirectTo: null,
      className: 'reset-extra',
      children: raw('<div data-testid="reset-extra-child">Extra</div>'),
    })
    expect(container.querySelector('#reset-two-factor')).not.toBeNull()
    expect(container.querySelector('#reset-token')).toBeNull()
    expect(container.querySelector('[data-testid="reset-extra-child"]')).not.toBeNull()
    expect(getControl(container, 'a', 'Go back').getAttribute('href')).toBe('/login')
    expect(container.textContent).not.toContain('Must be at least 8 characters')

    setInputValue(getInputByLabel(container, 'Enter New Password'), 'newpassword123')
    setInputValue(getInputByLabel(container, /Two-Factor Token/i), '654321')
    submitForm(container)

    await vi.waitFor(() => {
      expect(container.querySelector('[role="status"]')).not.toBeNull()
    })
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
