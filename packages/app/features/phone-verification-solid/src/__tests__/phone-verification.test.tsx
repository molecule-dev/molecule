// @vitest-environment jsdom

import { type JSX, Show } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { HttpError } from '@molecule/app-http'
import type * as AppSolid from '@molecule/app-solid'

import { PhoneVerification } from '../PhoneVerification.jsx'
import { PhoneVerificationModal } from '../PhoneVerificationModal.jsx'

const http = vi.hoisted(() => ({ post: vi.fn() }))

vi.mock('@molecule/app-solid', async (importOriginal) => ({
  ...(await importOriginal<typeof AppSolid>()),
  useHttpClient: () => http,
  useTranslation: () => ({
    t: (
      key: string,
      values?: Record<string, string | number>,
      options?: { defaultValue?: string },
    ) => {
      let text = options?.defaultValue ?? key
      if (values) {
        for (const [k, v] of Object.entries(values)) {
          text = text.replace(`{{${k}}}`, String(v))
        }
      }
      return text
    },
  }),
}))

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () =>
    new Proxy({} as Record<string, unknown>, {
      get: (_target, prop) => {
        if (prop === 'cn') {
          return (...args: unknown[]) => args.filter(Boolean).join(' ')
        }
        return () => ''
      },
    }),
}))

vi.mock('@molecule/app-ui-solid', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Alert: (props: { children?: JSX.Element }) => <div role="alert">{props.children}</div>,
  Badge: (props: { children?: JSX.Element; 'data-mol-id'?: string }) => (
    <span data-mol-id={props['data-mol-id']}>{props.children}</span>
  ),
  Button: (props: {
    children?: JSX.Element
    onClick?: () => void
    type?: 'button' | 'submit' | 'reset'
    disabled?: boolean
    loading?: boolean
    'data-mol-id'?: string
  }) => (
    <button
      type={props.type ?? 'button'}
      disabled={Boolean(props.disabled || props.loading)}
      onClick={() => props.onClick?.()}
      data-mol-id={props['data-mol-id']}
    >
      {props.children}
    </button>
  ),
  Flex: (props: { children?: JSX.Element }) => <div>{props.children}</div>,
  Input: (props: {
    label?: string
    value?: string
    onChange?: (event: Event) => void
    name?: string
    type?: string
    placeholder?: string
    'data-mol-id'?: string
  }) => (
    <label>
      {props.label}
      <input
        name={props.name}
        type={props.type ?? 'text'}
        placeholder={props.placeholder}
        value={props.value ?? ''}
        data-mol-id={props['data-mol-id']}
        onInput={(e) => props.onChange?.(e)}
      />
    </label>
  ),
  Modal: (props: { open: boolean; title?: string; children?: JSX.Element }) => (
    <Show when={props.open}>
      <div role="dialog" aria-label={props.title}>
        <h2>{props.title}</h2>
        {props.children}
      </div>
    </Show>
  ),
}))

const disposers: Array<() => void> = []

function mount(content: () => JSX.Element): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const dispose = render(content, host)
  disposers.push(() => {
    dispose()
    host.remove()
  })
  return host
}

function findButton(label: string, root: ParentNode = document): HTMLButtonElement {
  const btn = Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find(
    (el) => el.textContent?.trim() === label || el.getAttribute('aria-label') === label,
  )
  if (!btn) throw new Error(`Missing button "${label}"`)
  return btn
}

function findInputByLabel(label: string, root: ParentNode = document): HTMLInputElement {
  const lbl = Array.from(root.querySelectorAll<HTMLLabelElement>('label')).find(
    (el) => el.textContent?.trim() === label,
  )
  if (!lbl) throw new Error(`Missing label "${label}"`)
  const forId = lbl.getAttribute('for')
  const input = forId
    ? root.querySelector<HTMLInputElement>(`#${CSS.escape(forId)}`)
    : lbl.querySelector<HTMLInputElement>('input')
  if (!input) throw new Error(`Missing input for label "${label}"`)
  return input
}

function typeValue(input: HTMLInputElement, value: string): void {
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function getDialog(name?: string): HTMLElement {
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')
  if (!dialog) throw new Error('Missing dialog')
  if (name && dialog.getAttribute('aria-label') !== name) {
    throw new Error(`Expected dialog "${name}", found "${dialog.getAttribute('aria-label') ?? ''}"`)
  }
  return dialog
}

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  vi.resetAllMocks()
})

describe('@molecule/app-phone-verification-solid', () => {
  it('renders unverified state and completes two-step verification with auto-submit', async () => {
    const onRequestCode = vi.fn(async ({ phone }) => ({
      phone,
      maskedPhone: '+14\u2022\u2022\u2022\u2022\u20222671',
      resendAfterSeconds: 30,
    }))
    const onConfirmCode = vi.fn(async ({ phone }) => ({ verified: true, phone }))
    const onVerified = vi.fn()

    mount(() => (
      <PhoneVerification
        onRequestCode={onRequestCode}
        onConfirmCode={onConfirmCode}
        onVerified={onVerified}
      >
        <p data-testid="extra-help">Used for account recovery.</p>
      </PhoneVerification>
    ))

    expect(document.body.textContent).toContain('Not set')
    expect(document.querySelector('[data-testid="extra-help"]')).toBeTruthy()
    findButton('Verify phone').click()

    const dialog = getDialog('Verify phone number')

    // Empty submit surfaces inline validation without calling handler
    findButton('Send code', dialog).click()
    await vi.waitFor(() =>
      expect(dialog.querySelector('[role="alert"]')?.textContent).toBe('Enter your phone number.'),
    )
    expect(onRequestCode).not.toHaveBeenCalled()

    typeValue(findInputByLabel('Phone number', dialog), '+14155552671')
    findButton('Send code', dialog).click()

    await vi.waitFor(() => {
      expect(dialog.textContent).toContain(
        'Enter the verification code sent to +14\u2022\u2022\u2022\u2022\u20222671.',
      )
    })
    expect(onRequestCode).toHaveBeenCalledWith({ phone: '+14155552671' })

    // Entering 6 digits auto-submits confirmation and closes modal
    typeValue(findInputByLabel('Verification code', dialog), '123456')

    await vi.waitFor(() => {
      expect(onConfirmCode).toHaveBeenCalledWith({ code: '123456', phone: '+14155552671' })
      expect(onVerified).toHaveBeenCalledWith('+14155552671')
    })
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it('requires password and two-factor re-authentication when changing a verified phone', async () => {
    const onRequestCode = vi.fn(async ({ phone }) => ({ phone }))
    mount(() => (
      <PhoneVerification
        phone="+14155550001"
        verified
        requirePasswordOnChange
        requireTwoFactorOnChange
        onRequestCode={onRequestCode}
      />
    ))

    expect(document.body.textContent).toContain('Verified')
    findButton('Change phone').click()
    const dialog = getDialog('Change phone number')

    typeValue(findInputByLabel('Phone number', dialog), '+14155550002')
    findButton('Send code', dialog).click()
    await vi.waitFor(() =>
      expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(
        'Enter your current password.',
      ),
    )

    typeValue(findInputByLabel('Current password', dialog), 'secret-pw')
    findButton('Send code', dialog).click()
    await vi.waitFor(() =>
      expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(
        'Enter your two-factor code.',
      ),
    )

    typeValue(findInputByLabel('Two-factor code', dialog), '654321')
    findButton('Send code', dialog).click()

    await vi.waitFor(() => {
      expect(onRequestCode).toHaveBeenCalledWith({
        phone: '+14155550002',
        currentPassword: 'secret-pw',
        twoFactorCode: '654321',
      })
    })
  })

  it('uses default HTTP endpoints when custom callbacks are omitted and surfaces server errors', async () => {
    const reqConfig = { url: '/api/phone-verification/request', method: 'POST' as const }
    http.post.mockRejectedValueOnce(
      new HttpError(
        'Too Many Requests',
        429,
        {
          status: 429,
          statusText: 'Too Many Requests',
          headers: {},
          data: { error: 'Rate limit exceeded.' },
          config: reqConfig,
        },
        reqConfig,
      ),
    )
    http.post.mockResolvedValueOnce({ data: { phone: '+14155550003' } })
    http.post.mockResolvedValueOnce({ data: { verified: true, phone: '+14155550003' } })

    const onClose = vi.fn()
    const onVerified = vi.fn()
    mount(() => (
      <PhoneVerificationModal
        open
        onClose={onClose}
        autoSubmitCode={false}
        onVerified={onVerified}
      />
    ))

    const dialog = getDialog('Verify phone number')
    typeValue(findInputByLabel('Phone number', dialog), '+14155550003')
    findButton('Send code', dialog).click()

    await vi.waitFor(() => {
      expect(dialog.querySelector('[role="alert"]')?.textContent).toBe('Rate limit exceeded.')
    })

    findButton('Send code', dialog).click()
    await vi.waitFor(() => {
      expect(findInputByLabel('Verification code', dialog)).toBeTruthy()
    })
    expect(http.post).toHaveBeenCalledWith('/api/phone-verification/request', {
      phone: '+14155550003',
    })

    typeValue(findInputByLabel('Verification code', dialog), '777888')
    findButton('Verify code', dialog).click()

    await vi.waitFor(() => {
      expect(http.post).toHaveBeenCalledWith('/api/phone-verification/confirm', {
        code: '777888',
        phone: '+14155550003',
      })
      expect(onVerified).toHaveBeenCalledWith('+14155550003')
      expect(onClose).toHaveBeenCalled()
    })
  })

  it('displays local Error message thrown by custom onRequestCode and onConfirmCode', async () => {
    const onRequestCode = vi
      .fn()
      .mockRejectedValueOnce(new Error('Enter a valid phone number.'))
      .mockRejectedValueOnce(new Error('   '))
      .mockResolvedValueOnce({ phone: '+14155552671' })
    const onConfirmCode = vi
      .fn()
      .mockRejectedValueOnce(new Error('Verification code expired.'))
      .mockRejectedValueOnce(new Error('   '))
    const onClose = vi.fn()

    mount(() => (
      <PhoneVerificationModal
        open
        onClose={onClose}
        autoSubmitCode={false}
        onRequestCode={onRequestCode}
        onConfirmCode={onConfirmCode}
      />
    ))

    const dialog = getDialog('Verify phone number')
    typeValue(findInputByLabel('Phone number', dialog), '+14155552671')
    findButton('Send code', dialog).click()

    await vi.waitFor(() => {
      expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(
        'Enter a valid phone number.',
      )
    })

    findButton('Send code', dialog).click()
    await vi.waitFor(() => {
      expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(
        'Could not send verification code.',
      )
    })

    findButton('Send code', dialog).click()
    await vi.waitFor(() => {
      expect(findInputByLabel('Verification code', dialog)).toBeTruthy()
    })

    typeValue(findInputByLabel('Verification code', dialog), '123456')
    findButton('Verify code', dialog).click()

    await vi.waitFor(() => {
      expect(dialog.querySelector('[role="alert"]')?.textContent).toBe('Verification code expired.')
    })

    findButton('Verify code', dialog).click()
    await vi.waitFor(() => {
      expect(dialog.querySelector('[role="alert"]')?.textContent).toBe('Could not verify code.')
    })
  })

  it('preserves server-normalized phone number when navigating back from code step', async () => {
    const onRequestCode = vi.fn(async () => ({ phone: '+14155552671' }))
    const onClose = vi.fn()

    mount(() => (
      <PhoneVerificationModal
        open
        onClose={onClose}
        autoSubmitCode={false}
        onRequestCode={onRequestCode}
      />
    ))

    const dialog = getDialog('Verify phone number')
    typeValue(findInputByLabel('Phone number', dialog), '415-555-2671')
    findButton('Send code', dialog).click()

    await vi.waitFor(() => {
      expect(dialog.textContent).toContain('Enter the verification code sent to +14155552671.')
    })
    expect(onRequestCode).toHaveBeenCalledWith({ phone: '415-555-2671' })

    findButton('Back', dialog).click()
    expect(findInputByLabel('Phone number', dialog).value).toBe('+14155552671')

    findButton('Send code', dialog).click()
    await vi.waitFor(() => {
      expect(onRequestCode).toHaveBeenLastCalledWith({ phone: '+14155552671' })
    })
  })
})
