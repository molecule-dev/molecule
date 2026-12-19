// @vitest-environment jsdom
/**
 * Behavior and composability tests for the auth page layout and forms in
 * `@molecule/app-auth-ui-vue`: `AuthPageLayout`, `AuthFormField`,
 * `LoginForm`, `SignupForm`, `ForgotPasswordForm`, and `ResetPasswordForm`.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type App, createApp, defineComponent, h, nextTick, ref, type VNodeChild } from 'vue'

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

vi.mock('@molecule/app-vue', async (importOriginal) => {
  const { defineComponent: def, h: renderNode, ref: makeRef } = await import('vue')
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    useTranslation: () => ({
      t: (key: string, values?: Record<string, unknown>, opts?: { defaultValue?: string }) =>
        (opts?.defaultValue ?? key).replace(/\{\{(\w+)\}\}/g, (_, k: string) =>
          String(values?.[k] ?? ''),
        ),
    }),
    useNavigate: () => mockNavigate,
    useLogin: () => ({ status: makeRef(mockLoginState.status), login: mockLogin }),
    useSignup: () => ({ status: makeRef(mockSignupState.status), signup: mockSignup }),
    usePasswordReset: () => ({
      requestStatus: makeRef(mockResetState.requestStatus),
      confirmStatus: makeRef(mockResetState.confirmStatus),
      requestReset: mockRequestReset,
      confirmReset: mockConfirmReset,
    }),
    Link: def({
      name: 'Link',
      props: { to: { type: String, required: true } },
      setup(props, { slots, attrs }) {
        return () => renderNode('a', { href: props.to, ...attrs }, slots.default?.())
      },
    }),
  }
})

vi.mock('@molecule/app-icons', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getIcon: () => ({ paths: [{ d: 'M0 0' }], viewBox: '0 0 24 24' }),
}))

const {
  AuthFormField,
  AuthPageLayout,
  ForgotPasswordForm,
  LoginForm,
  ResetPasswordForm,
  SignupForm,
} = await import('../index.js')

const apps: App[] = []

/** Mounts a render function into a fresh DOM host. */
function mount(render: () => VNodeChild): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(defineComponent({ render }))
  apps.push(app)
  app.mount(host)
  return host
}

/** Finds an input by its associated `<label>` text (string or regex). */
function getInputByLabel(host: HTMLElement, matcher: string | RegExp): HTMLInputElement {
  const found = queryInputByLabel(host, matcher)
  if (!found) throw new Error(`Input not found for label ${String(matcher)}`)
  return found
}

/** Queries an input by its associated `<label>` text (string or regex). */
function queryInputByLabel(host: HTMLElement, matcher: string | RegExp): HTMLInputElement | null {
  for (const label of host.querySelectorAll('label')) {
    const text = label.textContent?.trim() ?? ''
    const matches = typeof matcher === 'string' ? text === matcher : matcher.test(text)
    if (matches) {
      const id = label.getAttribute('for')
      if (id) {
        const el = host.querySelector<HTMLInputElement>(`#${CSS.escape(id)}`)
        if (el) return el
      }
    }
  }
  return null
}

/** Finds a button by text or aria-label. */
function getButton(host: HTMLElement, name: string): HTMLButtonElement {
  const found = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
    (btn) => btn.textContent?.trim() === name || btn.getAttribute('aria-label') === name,
  )
  if (!found) throw new Error(`Button "${name}" not found`)
  return found
}

/** Finds an anchor by text or aria-label. */
function queryLink(host: HTMLElement, matcher: string | RegExp): HTMLAnchorElement | null {
  return (
    [...host.querySelectorAll<HTMLAnchorElement>('a')].find((a) => {
      const text = a.textContent?.trim() ?? ''
      const aria = a.getAttribute('aria-label') ?? ''
      return typeof matcher === 'string'
        ? text === matcher || aria === matcher
        : matcher.test(text) || matcher.test(aria)
    }) ?? null
  )
}

/** Updates an input's value and dispatches an `input` event. */
async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await nextTick()
}

/** Submits the first form inside host. */
async function submitForm(host: HTMLElement): Promise<void> {
  const form = host.querySelector('form')
  if (!form) throw new Error('Form not found')
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await nextTick()
}

beforeEach(() => {
  mockLoginState.status = 'idle'
  mockSignupState.status = 'idle'
  mockResetState.requestStatus = 'idle'
  mockResetState.confirmStatus = 'idle'
})

afterEach(() => {
  for (const app of apps.splice(0)) app.unmount()
  document.body.innerHTML = ''
  mockNavigate.mockReset()
  mockLogin.mockReset()
  mockSignup.mockReset()
  mockRequestReset.mockReset()
  mockConfirmReset.mockReset()
})

describe('AuthPageLayout and AuthFormField', () => {
  it('renders heading as srOnly by default, visible when showHeading is true, plus children and className', async () => {
    const showHeading = ref(false)
    const heading = ref('Log in')
    const subheading = ref<string | undefined>('Welcome back')
    const host = mount(() =>
      h(
        AuthPageLayout,
        {
          heading: heading.value,
          showHeading: showHeading.value,
          subheading: subheading.value,
          className: 'outer-extra',
          wrapperClassName: 'inner-extra',
          dataMolId: 'auth-layout',
        },
        () => [
          h(AuthFormField, { className: 'field-extra' }, () => [h('span', null, 'Custom field')]),
        ],
      ),
    )

    const section = host.querySelector('[data-mol-id="auth-layout"]')
    expect(section?.className).toContain('authPageBody')
    expect(section?.className).toContain('outer-extra')
    const h1 = host.querySelector('h1')!
    expect(h1.textContent).toBe('Log in')
    expect(h1.className).toContain('srOnly')
    expect(h1.className).not.toContain('pageHeaderTitle')
    expect(host.textContent).toContain('Welcome back')
    const customFieldSpan = host.querySelector('span')!
    expect(customFieldSpan.parentElement?.className).toContain('authField')
    expect(customFieldSpan.parentElement?.className).toContain('field-extra')

    heading.value = 'Page not found'
    showHeading.value = true
    subheading.value = undefined
    await nextTick()

    const visibleH1 = host.querySelector('h1')!
    expect(visibleH1.textContent).toBe('Page not found')
    expect(visibleH1.className).toContain('pageHeaderTitle')
    expect(visibleH1.className).not.toContain('srOnly')
  })
})

describe('LoginForm', () => {
  it('submits email/password via useLogin, redirects, and renders children + className', async () => {
    mockLogin.mockResolvedValue({})
    const host = mount(() =>
      h(LoginForm, { className: 'login-extra', redirectTo: '/dashboard' }, () => [
        h('div', { 'data-testid': 'oauth-slot' }, 'OAuth'),
      ]),
    )

    const root = host.querySelector('[data-mol-id="login-form"]')
    expect(root?.className).toContain('login-extra')
    expect(host.querySelector('[data-testid="oauth-slot"]')).not.toBeNull()
    expect(queryLink(host, 'Sign up')?.getAttribute('href')).toBe('/signup')
    expect(queryLink(host, 'Forgot password?')?.getAttribute('href')).toBe('/forgot-password')

    await typeInto(getInputByLabel(host, 'Email'), '  ada@example.com  ')
    await typeInto(getInputByLabel(host, 'Password'), 'secret123')
    await submitForm(host)

    await vi.waitFor(() => {
      expect(mockLogin).toHaveBeenCalledWith({
        email: 'ada@example.com',
        password: 'secret123',
      })
    })
    expect(mockNavigate).toHaveBeenCalledWith('/dashboard', { replace: true })
  })

  it('reveals 2FA input progressively on twoFactorRequired result and error challenge', async () => {
    mockLogin.mockResolvedValueOnce({ twoFactorRequired: true }).mockResolvedValueOnce({})
    const host = mount(() => h(LoginForm, { identifierMode: 'username', redirectTo: '/inbox' }))

    expect(queryInputByLabel(host, /Two-Factor Token/i)).toBeNull()
    await typeInto(getInputByLabel(host, 'Username'), 'ada')
    await typeInto(getInputByLabel(host, 'Password'), 'secret123')
    await submitForm(host)

    await vi.waitFor(() => {
      expect(queryInputByLabel(host, /Two-Factor Token/i)).not.toBeNull()
    })
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Token is required.')
    expect(mockNavigate).not.toHaveBeenCalled()

    await typeInto(getInputByLabel(host, /Two-Factor Token/i), '123456')
    await submitForm(host)

    await vi.waitFor(() => {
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
    const host = mount(() =>
      h(LoginForm, {
        twoFactor: 'always',
        onSignUp,
        onForgotPassword,
        onSubmit,
        formatError: () => 'Formatted failure',
        redirectTo: null,
      }),
    )

    expect(queryInputByLabel(host, /Two-Factor Token/i)).not.toBeNull()
    getButton(host, 'Sign up').click()
    getButton(host, 'Forgot password?').click()
    expect(onSignUp).toHaveBeenCalledOnce()
    expect(onForgotPassword).toHaveBeenCalledOnce()

    await typeInto(getInputByLabel(host, 'Email'), 'a@b.com')
    await typeInto(getInputByLabel(host, 'Password'), 'wrongpass')
    await submitForm(host)

    await vi.waitFor(() => {
      expect(host.querySelector('[role="alert"]')).not.toBeNull()
    })
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Formatted failure')
  })
})

describe('SignupForm', () => {
  it('renders Back link, hides password hint by default, composes children before buttons, and submits', async () => {
    mockSignup.mockResolvedValue({})
    const host = mount(() =>
      h(
        SignupForm,
        { className: 'signup-extra', showName: false, identifierMode: 'username' },
        () => [h('div', { 'data-testid': 'extra-plan' }, 'Plan selector')],
      ),
    )

    const root = host.querySelector('[data-mol-id="signup-form"]')
    expect(root?.className).toContain('signup-extra')
    expect(queryInputByLabel(host, /^Name/i)).toBeNull()
    expect(host.querySelector('[data-testid="extra-plan"]')).not.toBeNull()
    expect(queryLink(host, 'Go back')?.getAttribute('href')).toBe('/login')
    expect(host.textContent).not.toContain('Must be at least 8 characters')

    await typeInto(getInputByLabel(host, 'Username'), 'grace')
    await typeInto(getInputByLabel(host, /Password/i), 'longenough1')
    await submitForm(host)

    await vi.waitFor(() => {
      expect(mockSignup).toHaveBeenCalledWith({
        email: 'grace',
        password: 'longenough1',
        name: undefined,
      })
    })
    expect(mockNavigate).toHaveBeenCalledWith('/', { replace: true })
  })

  it('renders password hint when showPasswordHint is enabled', () => {
    const host = mount(() => h(SignupForm, { showPasswordHint: true, minPasswordLength: 12 }))
    expect(host.textContent).toContain('Must be at least 12 characters')
  })
})

describe('ForgotPasswordForm', () => {
  it('submits reset request and preserves Back navigation before and after submit', async () => {
    mockRequestReset.mockResolvedValue(undefined)
    const host = mount(() =>
      h(
        ForgotPasswordForm,
        {
          identifierMode: 'username',
          identifierRequired: false,
          showContinue: false,
          className: 'forgot-extra',
        },
        () => [h('div', { 'data-testid': 'backup-email' }, 'Backup email')],
      ),
    )

    expect(host.querySelector('[data-testid="backup-email"]')).not.toBeNull()
    expect(queryLink(host, 'Go back')?.getAttribute('href')).toBe('/login')

    await typeInto(getInputByLabel(host, 'Username'), 'alan')
    await submitForm(host)

    await vi.waitFor(() => {
      expect(host.querySelector('[role="status"]')).not.toBeNull()
    })
    expect(mockRequestReset).toHaveBeenCalledWith({ email: 'alan' })
    expect(queryLink(host, 'Go back')?.getAttribute('href')).toBe('/login')
    expect(queryLink(host, /Continue/i)).toBeNull()
  })
})

describe('ResetPasswordForm', () => {
  it('submits confirmReset + login with twoFactorToken and supports completed state', async () => {
    mockConfirmReset.mockResolvedValue(undefined)
    mockLogin.mockResolvedValue({})
    const host = mount(() =>
      h(
        ResetPasswordForm,
        {
          identifierMode: 'username',
          defaultIdentifier: 'alan',
          showToken: false,
          initialToken: 'tok_123',
          twoFactor: 'always',
          redirectTo: null,
          className: 'reset-extra',
        },
        () => [h('div', { 'data-testid': 'reset-extra-child' }, 'Extra')],
      ),
    )

    expect(queryInputByLabel(host, /Token/i)).not.toBeNull()
    expect(queryInputByLabel(host, /Password Reset Token/i)).toBeNull()
    expect(host.querySelector('[data-testid="reset-extra-child"]')).not.toBeNull()
    expect(queryLink(host, 'Go back')?.getAttribute('href')).toBe('/login')
    expect(host.textContent).not.toContain('Must be at least 8 characters')

    await typeInto(getInputByLabel(host, 'Enter New Password'), 'newpassword123')
    await typeInto(getInputByLabel(host, /Two-Factor Token/i), '654321')
    await submitForm(host)

    await vi.waitFor(() => {
      expect(host.querySelector('[role="status"]')).not.toBeNull()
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
