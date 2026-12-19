// @vitest-environment jsdom
/**
 * Behavior and composability tests for the auth page layout and forms in
 * `@molecule/app-auth-ui-solid`: `AuthPageLayout`, `AuthFormField`,
 * `LoginForm`, `SignupForm`, `ForgotPasswordForm`, and `ResetPasswordForm`.
 *
 * @module
 */

import { createSignal, type JSX } from 'solid-js'
import { render } from 'solid-js/web'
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

vi.mock('@molecule/app-solid', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>, opts?: { defaultValue?: string }) =>
      (opts?.defaultValue ?? key).replace(/\{\{(\w+)\}\}/g, (_, k: string) =>
        String(values?.[k] ?? ''),
      ),
  }),
  useNavigate: () => mockNavigate,
  useLogin: () => ({ status: () => mockLoginState.status, login: mockLogin }),
  useSignup: () => ({ status: () => mockSignupState.status, signup: mockSignup }),
  usePasswordReset: () => ({
    requestStatus: () => mockResetState.requestStatus,
    confirmStatus: () => mockResetState.confirmStatus,
    requestReset: mockRequestReset,
    confirmReset: mockConfirmReset,
  }),
  Link: (props: { to: string; children?: JSX.Element; class?: string; 'aria-label'?: string }) => (
    <a href={props.to} class={props.class} aria-label={props['aria-label']}>
      {props.children}
    </a>
  ),
}))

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

const disposers: Array<() => void> = []

/** Mounts a Solid component into a fresh container and registers cleanup. */
function mount(view: () => JSX.Element): HTMLDivElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(view, container))
  return container
}

/** Finds an input by its associated `<label>` text. */
function inputByLabel(container: HTMLElement, labelPattern: string | RegExp): HTMLInputElement {
  const labels = [...container.querySelectorAll('label')]
  const match = labels.find((label) => {
    const text = label.textContent ?? ''
    return typeof labelPattern === 'string' ? text === labelPattern : labelPattern.test(text)
  })
  if (!match) throw new Error(`No label matching ${String(labelPattern)}`)
  const id = match.getAttribute('for')
  const input = id ? container.querySelector<HTMLInputElement>(`#${CSS.escape(id)}`) : null
  if (!input) throw new Error(`No input for label ${String(labelPattern)}`)
  return input
}

/** Finds an input by label or returns null when absent. */
function queryInputByLabel(
  container: HTMLElement,
  labelPattern: string | RegExp,
): HTMLInputElement | null {
  try {
    return inputByLabel(container, labelPattern)
  } catch (_error) {
    /* Absent label is expected for query* helper. */
    return null
  }
}

/** Updates an input's value and dispatches a bubbling `input` event. */
function typeInto(input: HTMLInputElement, value: string): void {
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

/** Finds a button by text or aria-label. */
function buttonByName(container: HTMLElement, name: string | RegExp): HTMLButtonElement {
  const buttons = [...container.querySelectorAll('button')]
  const match = buttons.find((button) => {
    const label = button.getAttribute('aria-label') ?? button.textContent ?? ''
    return typeof name === 'string' ? label.trim() === name : name.test(label)
  })
  if (!match) throw new Error(`No button named ${String(name)}`)
  return match
}

/** Finds a link by text or aria-label. */
function linkByName(container: HTMLElement, name: string | RegExp): HTMLAnchorElement | null {
  const links = [...container.querySelectorAll('a')]
  return (
    links.find((link) => {
      const label = link.getAttribute('aria-label') ?? link.textContent ?? ''
      return typeof name === 'string' ? label.trim() === name : name.test(label)
    }) ?? null
  )
}

/** Waits for pending microtasks and macrotasks. */
async function flush(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

beforeEach(() => {
  mockLoginState.status = 'idle'
  mockSignupState.status = 'idle'
  mockResetState.requestStatus = 'idle'
  mockResetState.confirmStatus = 'idle'
})

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  mockNavigate.mockReset()
  mockLogin.mockReset()
  mockSignup.mockReset()
  mockRequestReset.mockReset()
  mockConfirmReset.mockReset()
})

describe('AuthPageLayout and AuthFormField', () => {
  it('renders heading as srOnly by default, visible when showHeading is true, plus children and className', () => {
    const [showHeading, setShowHeading] = createSignal(false)
    const [heading, setHeading] = createSignal('Log in')
    const container = mount(() => (
      <AuthPageLayout
        heading={heading()}
        showHeading={showHeading()}
        subheading="Welcome back"
        className="outer-extra"
        wrapperClassName="inner-extra"
        dataMolId="auth-layout"
      >
        <AuthFormField className="field-extra">
          <span>Custom field</span>
        </AuthFormField>
      </AuthPageLayout>
    ))
    const section = container.querySelector('[data-mol-id="auth-layout"]')
    expect(section?.className).toContain('authPageBody')
    expect(section?.className).toContain('outer-extra')
    const h1 = container.querySelector('h1')!
    expect(h1.textContent).toBe('Log in')
    expect(h1.className).toContain('srOnly')
    expect(h1.className).not.toContain('pageHeaderTitle')
    expect(container.textContent).toContain('Welcome back')
    const customSpan = container.querySelector('span')!
    expect(customSpan.parentElement?.className).toContain('authField')
    expect(customSpan.parentElement?.className).toContain('field-extra')

    setHeading('Page not found')
    setShowHeading(true)
    const visibleH1 = container.querySelector('h1')!
    expect(visibleH1.textContent).toBe('Page not found')
    expect(visibleH1.className).toContain('pageHeaderTitle')
    expect(visibleH1.className).not.toContain('srOnly')
  })
})

describe('LoginForm', () => {
  it('submits email/password via useLogin, redirects, and renders children + className', async () => {
    mockLogin.mockResolvedValue({})
    const container = mount(() => (
      <LoginForm className="login-extra" redirectTo="/dashboard">
        <div data-testid="oauth-slot">OAuth</div>
      </LoginForm>
    ))
    const root = container.querySelector('[data-mol-id="login-form"]')
    expect(root?.className).toContain('login-extra')
    expect(container.querySelector('[data-testid="oauth-slot"]')).not.toBeNull()
    expect(linkByName(container, 'Sign up')?.getAttribute('href')).toBe('/signup')
    expect(linkByName(container, 'Forgot password?')?.getAttribute('href')).toBe('/forgot-password')

    typeInto(inputByLabel(container, 'Email'), '  ada@example.com  ')
    typeInto(inputByLabel(container, 'Password'), 'secret123')
    buttonByName(container, 'Log in').click()
    await flush()

    expect(mockLogin).toHaveBeenCalledWith({
      email: 'ada@example.com',
      password: 'secret123',
    })
    expect(mockNavigate).toHaveBeenCalledWith('/dashboard', { replace: true })
  })

  it('reveals 2FA input progressively on twoFactorRequired result and error challenge', async () => {
    mockLogin.mockResolvedValueOnce({ twoFactorRequired: true }).mockResolvedValueOnce({})
    const container = mount(() => <LoginForm identifierMode="username" redirectTo="/inbox" />)

    expect(queryInputByLabel(container, /Two-Factor Token/i)).toBeNull()
    typeInto(inputByLabel(container, 'Username'), 'ada')
    typeInto(inputByLabel(container, 'Password'), 'secret123')
    buttonByName(container, 'Log in').click()
    await flush()

    const twoFactorInput = inputByLabel(container, /Two-Factor Token/i)
    expect(twoFactorInput).toBeDefined()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Token is required.')
    expect(mockNavigate).not.toHaveBeenCalled()

    typeInto(twoFactorInput, '123456')
    buttonByName(container, 'Log in').click()
    await flush()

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
    const container = mount(() => (
      <LoginForm
        twoFactor="always"
        onSignUp={onSignUp}
        onForgotPassword={onForgotPassword}
        onSubmit={onSubmit}
        formatError={() => 'Formatted failure'}
        redirectTo={null}
      />
    ))
    expect(inputByLabel(container, /Two-Factor Token/i)).toBeDefined()
    buttonByName(container, 'Sign up').click()
    buttonByName(container, 'Forgot password?').click()
    expect(onSignUp).toHaveBeenCalledOnce()
    expect(onForgotPassword).toHaveBeenCalledOnce()

    typeInto(inputByLabel(container, 'Email'), 'a@b.com')
    typeInto(inputByLabel(container, 'Password'), 'wrongpass')
    buttonByName(container, 'Log in').click()
    await flush()

    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Formatted failure')
  })
})

describe('SignupForm', () => {
  it('renders Back link, hides password hint by default, composes children before buttons, and submits', async () => {
    mockSignup.mockResolvedValue({})
    const container = mount(() => (
      <SignupForm className="signup-extra" showName={false} identifierMode="username">
        <div data-testid="extra-plan">Plan selector</div>
      </SignupForm>
    ))
    const root = container.querySelector('[data-mol-id="signup-form"]')
    expect(root?.className).toContain('signup-extra')
    expect(queryInputByLabel(container, /^Name/i)).toBeNull()
    expect(container.querySelector('[data-testid="extra-plan"]')).not.toBeNull()
    expect(linkByName(container, 'Go back')?.getAttribute('href')).toBe('/login')
    expect(container.textContent).not.toContain('Must be at least 8 characters')

    typeInto(inputByLabel(container, 'Username'), 'grace')
    typeInto(inputByLabel(container, /Password/i), 'longenough1')
    buttonByName(container, 'Sign up').click()
    await flush()

    expect(mockSignup).toHaveBeenCalledWith({
      email: 'grace',
      password: 'longenough1',
      name: undefined,
    })
    expect(mockNavigate).toHaveBeenCalledWith('/', { replace: true })
  })

  it('renders password hint when showPasswordHint is enabled', () => {
    const container = mount(() => <SignupForm showPasswordHint minPasswordLength={12} />)
    expect(container.textContent).toContain('Must be at least 12 characters')
  })
})

describe('ForgotPasswordForm', () => {
  it('submits reset request and preserves Back navigation before and after submit', async () => {
    mockRequestReset.mockResolvedValue(undefined)
    const container = mount(() => (
      <ForgotPasswordForm
        identifierMode="username"
        identifierRequired={false}
        showContinue={false}
        className="forgot-extra"
      >
        <div data-testid="backup-email">Backup email</div>
      </ForgotPasswordForm>
    ))
    expect(container.querySelector('[data-testid="backup-email"]')).not.toBeNull()
    expect(linkByName(container, 'Go back')?.getAttribute('href')).toBe('/login')

    typeInto(inputByLabel(container, 'Username'), 'alan')
    buttonByName(container, 'Submit').click()
    await flush()

    expect(container.querySelector('[role="status"]')).not.toBeNull()
    expect(mockRequestReset).toHaveBeenCalledWith({ email: 'alan' })
    expect(linkByName(container, 'Go back')?.getAttribute('href')).toBe('/login')
    expect(linkByName(container, /Continue/i)).toBeNull()
  })
})

describe('ResetPasswordForm', () => {
  it('submits confirmReset + login with twoFactorToken and supports completed state', async () => {
    mockConfirmReset.mockResolvedValue(undefined)
    mockLogin.mockResolvedValue({})
    const container = mount(() => (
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
      </ResetPasswordForm>
    ))
    expect(queryInputByLabel(container, /Token/i)).not.toBeNull()
    expect(queryInputByLabel(container, /Password Reset Token/i)).toBeNull()
    expect(container.querySelector('[data-testid="reset-extra-child"]')).not.toBeNull()
    expect(linkByName(container, 'Go back')?.getAttribute('href')).toBe('/login')
    expect(container.textContent).not.toContain('Must be at least 8 characters')

    typeInto(inputByLabel(container, 'Enter New Password'), 'newpassword123')
    typeInto(inputByLabel(container, /Two-Factor Token/i), '654321')
    buttonByName(container, 'Set password & log in').click()
    await flush()

    expect(container.querySelector('[role="status"]')).not.toBeNull()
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
