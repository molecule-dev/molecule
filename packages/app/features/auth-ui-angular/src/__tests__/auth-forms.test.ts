// @vitest-environment jsdom
/**
 * Behavior and composability tests for the auth page layout and forms in
 * `@molecule/app-auth-ui-angular`: `AuthPageLayout`, `AuthFormField`,
 * `LoginForm`, `SignupForm`, `ForgotPasswordForm`, and `ResetPasswordForm`.
 *
 * @module
 */

import '@angular/compiler'
import type { Type } from '@angular/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { type RenderedFixture, renderFixture } from './render.js'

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

vi.mock('@molecule/app-angular', async (importOriginal) => {
  const { Directive } = await import('@angular/core')
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    useTranslation: () => ({
      t: (key: string, values?: Record<string, unknown>, opts?: { defaultValue?: string }) =>
        (opts?.defaultValue ?? key).replace(/\{\{(\w+)\}\}/g, (_, k: string) =>
          String(values?.[k] ?? ''),
        ),
    }),
    useNavigate: () => mockNavigate,
    useLogin: () => ({
      get status() {
        return mockLoginState.status
      },
      login: mockLogin,
    }),
    useSignup: () => ({
      get status() {
        return mockSignupState.status
      },
      signup: mockSignup,
    }),
    usePasswordReset: () => ({
      get requestStatus() {
        return mockResetState.requestStatus
      },
      get confirmStatus() {
        return mockResetState.confirmStatus
      },
      requestReset: mockRequestReset,
      confirmReset: mockConfirmReset,
    }),
    Link: Directive({
      selector: 'a[molLink]',
      standalone: true,
      inputs: ['molLink', 'replace', 'state'],
      host: { '[attr.href]': 'molLink' },
    })(
      class MockLink {
        molLink = ''
        replace?: boolean
        state?: unknown
      },
    ),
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

const fixtures: RenderedFixture[] = []

async function mount(
  template: string,
  props: Record<string, unknown>,
  imports: Type<unknown>[],
): Promise<RenderedFixture> {
  const f = await renderFixture(template, props, imports)
  fixtures.push(f)
  return f
}

function setInputValue(host: HTMLElement, labelPattern: RegExp, value: string): void {
  const labels = Array.from(host.querySelectorAll<HTMLLabelElement>('label'))
  const label = labels.find((el) => labelPattern.test(el.textContent?.trim() ?? ''))
  if (!label) throw new Error(`No label matching ${labelPattern}`)
  const id = label.getAttribute('for')
  const input = id ? host.querySelector<HTMLInputElement>(`#${CSS.escape(id)}`) : null
  if (!input) throw new Error(`No input for label ${label.textContent}`)
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function getInputByLabel(host: HTMLElement, labelPattern: RegExp): HTMLInputElement | null {
  const labels = Array.from(host.querySelectorAll<HTMLLabelElement>('label'))
  const label = labels.find((el) => labelPattern.test(el.textContent?.trim() ?? ''))
  if (!label) return null
  const id = label.getAttribute('for')
  return id ? host.querySelector<HTMLInputElement>(`#${CSS.escape(id)}`) : null
}

function submitForm(host: HTMLElement): void {
  const form = host.querySelector('form')
  if (!form) throw new Error('No form rendered')
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
}

beforeEach(() => {
  mockLoginState.status = 'idle'
  mockSignupState.status = 'idle'
  mockResetState.requestStatus = 'idle'
  mockResetState.confirmStatus = 'idle'
})

afterEach(async () => {
  for (const f of fixtures.splice(0)) await f.destroy()
  mockNavigate.mockReset()
  mockLogin.mockReset()
  mockSignup.mockReset()
  mockRequestReset.mockReset()
  mockConfirmReset.mockReset()
})

describe('AuthPageLayout and AuthFormField', () => {
  it('renders heading as srOnly by default, visible when showHeading is true, plus children and className', async () => {
    const f = await mount(
      `<section
        mol-auth-page-layout
        [heading]="p['heading']"
        [showHeading]="p['showHeading']"
        [subheading]="p['subheading']"
        [className]="p['className']"
        [wrapperClassName]="p['wrapperClassName']"
        [dataMolId]="p['dataMolId']"
      >
        <div mol-auth-form-field [className]="'field-extra'">
          <span>Custom field</span>
        </div>
      </section>`,
      {
        heading: 'Log in',
        showHeading: false,
        subheading: 'Welcome back',
        className: 'outer-extra',
        wrapperClassName: 'inner-extra',
        dataMolId: 'auth-layout',
      },
      [AuthPageLayout as Type<unknown>, AuthFormField as Type<unknown>],
    )

    const section = f.host.querySelector('[data-mol-id="auth-layout"]')
    expect(section?.className).toContain('authPageBody')
    expect(section?.className).toContain('outer-extra')
    const h1 = f.host.querySelector('h1')
    expect(h1?.textContent?.trim()).toBe('Log in')
    expect(h1?.className).toContain('srOnly')
    expect(h1?.className).not.toContain('pageHeaderTitle')
    expect(f.host.textContent).toContain('Welcome back')
    const customField = f.host.querySelector('div[mol-auth-form-field]')
    expect(customField?.className).toContain('authField')
    expect(customField?.className).toContain('field-extra')

    await f.setProps({ heading: 'Page not found', showHeading: true })
    const visibleH1 = f.host.querySelector('h1')
    expect(visibleH1?.textContent?.trim()).toBe('Page not found')
    expect(visibleH1?.className).toContain('pageHeaderTitle')
    expect(visibleH1?.className).not.toContain('srOnly')
  })
})

describe('LoginForm', () => {
  it('submits email/password via useLogin, redirects, and renders children + className', async () => {
    mockLogin.mockResolvedValue({})
    const f = await mount(
      `<div mol-login-form [className]="'login-extra'" [redirectTo]="'/dashboard'">
        <div data-testid="oauth-slot">OAuth</div>
      </div>`,
      {},
      [LoginForm as Type<unknown>],
    )

    const root = f.host.querySelector('[data-mol-id="login-form"]')
    expect(root?.className).toContain('login-extra')
    expect(f.host.querySelector('[data-testid="oauth-slot"]')?.textContent).toBe('OAuth')
    expect(f.host.querySelector('a[href="/signup"]')?.textContent?.trim()).toBe('Sign up')
    expect(f.host.querySelector('a[href="/forgot-password"]')?.textContent?.trim()).toBe(
      'Forgot password?',
    )

    setInputValue(f.host, /^Email$/, '  ada@example.com  ')
    setInputValue(f.host, /^Password$/, 'secret123')
    await f.refresh()
    submitForm(f.host)
    await f.refresh()

    expect(mockLogin).toHaveBeenCalledWith({
      email: 'ada@example.com',
      password: 'secret123',
    })
    expect(mockNavigate).toHaveBeenCalledWith('/dashboard', { replace: true })
  })

  it('reveals 2FA input progressively on twoFactorRequired result and error challenge', async () => {
    mockLogin.mockResolvedValueOnce({ twoFactorRequired: true }).mockResolvedValueOnce({})
    const f = await mount(
      `<div mol-login-form [identifierMode]="'username'" [redirectTo]="'/inbox'"></div>`,
      {},
      [LoginForm as Type<unknown>],
    )

    expect(getInputByLabel(f.host, /Two-Factor Token/i)).toBeNull()
    setInputValue(f.host, /^Username$/, 'ada')
    setInputValue(f.host, /^Password$/, 'secret123')
    await f.refresh()
    submitForm(f.host)
    await f.refresh()

    expect(getInputByLabel(f.host, /Two-Factor Token/i)).not.toBeNull()
    expect(f.host.querySelector('[role="alert"]')?.textContent?.trim()).toBe('Token is required.')
    expect(mockNavigate).not.toHaveBeenCalled()

    setInputValue(f.host, /Two-Factor Token/i, '123456')
    await f.refresh()
    submitForm(f.host)
    await f.refresh()

    expect(mockLogin).toHaveBeenLastCalledWith({
      email: 'ada',
      username: 'ada',
      password: 'secret123',
      twoFactorToken: '123456',
    })
    expect(mockNavigate).toHaveBeenCalledWith('/inbox', { replace: true })
  })

  it('supports twoFactor="always", custom onSubmit, onSignUp/onForgotPassword, and formatError', async () => {
    const onSignUp = vi.fn()
    const onForgotPassword = vi.fn()
    const onSubmit = vi.fn().mockRejectedValue(new Error('Invalid credentials'))
    const f = await mount(
      `<div
        mol-login-form
        [twoFactor]="'always'"
        [onSignUp]="p['onSignUp']"
        [onForgotPassword]="p['onForgotPassword']"
        [onSubmit]="p['onSubmit']"
        [formatError]="p['formatError']"
        [redirectTo]="null"
      ></div>`,
      {
        onSignUp,
        onForgotPassword,
        onSubmit,
        formatError: () => 'Formatted failure',
      },
      [LoginForm as Type<unknown>],
    )

    expect(getInputByLabel(f.host, /Two-Factor Token/i)).not.toBeNull()
    const buttons = Array.from(f.host.querySelectorAll<HTMLButtonElement>('button'))
    buttons.find((b) => b.textContent?.trim() === 'Sign up')?.click()
    buttons.find((b) => b.textContent?.trim() === 'Forgot password?')?.click()
    expect(onSignUp).toHaveBeenCalledOnce()
    expect(onForgotPassword).toHaveBeenCalledOnce()

    setInputValue(f.host, /^Email$/, 'a@b.com')
    setInputValue(f.host, /^Password$/, 'wrongpass')
    await f.refresh()
    submitForm(f.host)
    await f.refresh()

    expect(f.host.querySelector('[role="alert"]')?.textContent?.trim()).toBe('Formatted failure')
  })
})

describe('SignupForm', () => {
  it('renders Back link, hides password hint by default, composes children before buttons, and submits', async () => {
    mockSignup.mockResolvedValue({})
    const f = await mount(
      `<div mol-signup-form [className]="'signup-extra'" [showName]="false" [identifierMode]="'username'">
        <div data-testid="extra-plan">Plan selector</div>
      </div>`,
      {},
      [SignupForm as Type<unknown>],
    )

    const root = f.host.querySelector('[data-mol-id="signup-form"]')
    expect(root?.className).toContain('signup-extra')
    expect(getInputByLabel(f.host, /^Name/i)).toBeNull()
    expect(f.host.querySelector('[data-testid="extra-plan"]')?.textContent).toBe('Plan selector')
    expect(f.host.querySelector('a[aria-label="Go back"]')?.getAttribute('href')).toBe('/login')
    expect(f.host.textContent).not.toContain('Must be at least 8 characters')

    setInputValue(f.host, /^Username$/, 'grace')
    setInputValue(f.host, /Password/i, 'longenough1')
    await f.refresh()
    submitForm(f.host)
    await f.refresh()

    expect(mockSignup).toHaveBeenCalledWith({
      email: 'grace',
      password: 'longenough1',
      name: undefined,
    })
    expect(mockNavigate).toHaveBeenCalledWith('/', { replace: true })
  })

  it('renders password hint when showPasswordHint is enabled', async () => {
    const f = await mount(
      `<div mol-signup-form [showPasswordHint]="true" [minPasswordLength]="12"></div>`,
      {},
      [SignupForm as Type<unknown>],
    )
    expect(f.host.textContent).toContain('Must be at least 12 characters')
  })
})

describe('ForgotPasswordForm', () => {
  it('submits reset request and preserves Back navigation before and after submit', async () => {
    mockRequestReset.mockResolvedValue(undefined)
    const f = await mount(
      `<div
        mol-forgot-password-form
        [identifierMode]="'username'"
        [identifierRequired]="false"
        [showContinue]="false"
        [className]="'forgot-extra'"
      >
        <div data-testid="backup-email">Backup email</div>
      </div>`,
      {},
      [ForgotPasswordForm as Type<unknown>],
    )

    expect(f.host.querySelector('[data-testid="backup-email"]')?.textContent).toBe('Backup email')
    expect(f.host.querySelector('a[aria-label="Go back"]')?.getAttribute('href')).toBe('/login')

    setInputValue(f.host, /^Username$/, 'alan')
    await f.refresh()
    submitForm(f.host)
    await f.refresh()

    expect(f.host.querySelector('[role="status"]')).not.toBeNull()
    expect(mockRequestReset).toHaveBeenCalledWith({ email: 'alan' })
    expect(f.host.querySelector('a[aria-label="Go back"]')?.getAttribute('href')).toBe('/login')
    expect(f.host.querySelector('a[href="/reset-password"]')).toBeNull()
  })
})

describe('ResetPasswordForm', () => {
  it('submits confirmReset + login with twoFactorToken and supports completed state', async () => {
    mockConfirmReset.mockResolvedValue(undefined)
    mockLogin.mockResolvedValue({})
    const f = await mount(
      `<div
        mol-reset-password-form
        [identifierMode]="'username'"
        [defaultIdentifier]="'alan'"
        [showToken]="false"
        [initialToken]="'tok_123'"
        [twoFactor]="'always'"
        [redirectTo]="null"
        [className]="'reset-extra'"
      >
        <div data-testid="reset-extra-child">Extra</div>
      </div>`,
      {},
      [ResetPasswordForm as Type<unknown>],
    )

    expect(getInputByLabel(f.host, /Two-Factor Token/i)).not.toBeNull()
    expect(getInputByLabel(f.host, /Password Reset Token/i)).toBeNull()
    expect(f.host.textContent).not.toContain('Must be at least 8 characters')
    expect(f.host.querySelector('[data-testid="reset-extra-child"]')?.textContent).toBe('Extra')
    expect(f.host.querySelector('a[aria-label="Go back"]')?.getAttribute('href')).toBe('/login')

    setInputValue(f.host, /^Enter New Password$/, 'newpassword123')
    setInputValue(f.host, /Two-Factor Token/i, '654321')
    await f.refresh()
    submitForm(f.host)
    await f.refresh()

    expect(f.host.querySelector('[role="status"]')).not.toBeNull()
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
