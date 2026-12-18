// @vitest-environment jsdom

import '@molecule/app-framework-conformance/ui/setup'
import type { Component } from 'svelte'
import { createRawSnippet, flushSync, mount, unmount } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { HttpError } from '@molecule/app-http'

import { PhoneVerification, PhoneVerificationModal } from '../index.js'

const http = vi.hoisted(() => ({ post: vi.fn() }))

vi.mock('@molecule/app-svelte', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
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

const mounted: Array<{ instance: ReturnType<typeof mount>; container: HTMLElement }> = []

function render<Props extends Record<string, unknown>>(
  component: Component<Props>,
  props?: Props,
): { container: HTMLElement; dispose: () => Promise<void> } {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const instance = mount(component, { target: container, props: (props ?? {}) as Props })
  flushSync()
  const entry = { instance, container }
  mounted.push(entry)
  const dispose = async (): Promise<void> => {
    const idx = mounted.indexOf(entry)
    if (idx !== -1) mounted.splice(idx, 1)
    await unmount(instance)
    container.remove()
  }
  return { container, dispose }
}

function getByLabel(root: ParentNode, labelText: string): HTMLInputElement {
  const labels = [...root.querySelectorAll('label')]
  const match = labels.find((el) => el.textContent?.replace(/\*$/, '').trim() === labelText)
  const id = match?.getAttribute('for')
  if (id) {
    const el = document.getElementById(id)
    if (el instanceof HTMLInputElement) return el
  }
  const nested = match?.querySelector('input')
  if (nested instanceof HTMLInputElement) return nested
  throw new Error(`No labeled input "${labelText}"`)
}

function getButton(root: ParentNode, name: string): HTMLButtonElement {
  const matches = [...root.querySelectorAll('button')].filter(
    (btn) => btn.textContent?.trim() === name || btn.getAttribute('aria-label') === name,
  )
  if (matches.length === 0) throw new Error(`No button "${name}"`)
  return matches[0]
}

function getDialog(expectedTitle?: string): HTMLElement {
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')
  if (!dialog) throw new Error('No open dialog')
  if (expectedTitle) {
    const labelledBy = dialog.getAttribute('aria-labelledby')
    const headingText = labelledBy ? document.getElementById(labelledBy)?.textContent?.trim() : ''
    expect(headingText).toBe(expectedTitle)
  }
  return dialog
}

function typeValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set
  if (setter) setter.call(input, value)
  else input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
  flushSync()
}

function clickEl(el: HTMLElement): void {
  el.click()
  flushSync()
}

function submitForm(form: HTMLFormElement): void {
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  flushSync()
}

function waitFor(assertion: () => void): Promise<void> {
  return vi.waitFor(() => {
    flushSync()
    assertion()
  })
}

afterEach(async () => {
  for (const { instance, container } of mounted.splice(0)) {
    await unmount(instance)
    container.remove()
  }
  document.body.innerHTML = ''
  vi.resetAllMocks()
})

describe('@molecule/app-phone-verification-svelte', () => {
  it('renders unverified state and completes two-step verification with auto-submit', async () => {
    const masked = `+14${String.fromCodePoint(0x2022).repeat(5)}2671`
    const onRequestCode = vi.fn(async ({ phone }: { phone: string }) => ({
      phone,
      maskedPhone: masked,
      resendAfterSeconds: 30,
    }))
    const onConfirmCode = vi.fn(async ({ phone }: { phone: string }) => ({
      verified: true,
      phone,
    }))
    const onVerified = vi.fn()
    const extraHelp = createRawSnippet(() => ({
      render: () => '<p data-testid="extra-help">Used for account recovery.</p>',
    }))

    const { container } = render(PhoneVerification, {
      onRequestCode,
      onConfirmCode,
      onVerified,
      children: extraHelp,
    })

    expect(
      container.querySelector('[data-mol-id="phone-verification-value"]')?.textContent?.trim(),
    ).toBe('Not set')
    expect(container.querySelector('[data-testid="extra-help"]')).toBeTruthy()
    clickEl(getButton(container, 'Verify phone'))

    const dialog = getDialog('Verify phone number')

    // Empty submit surfaces inline validation without calling handler
    submitForm(dialog.querySelector('form')!)
    expect(dialog.querySelector('[role="alert"]')?.textContent?.trim()).toBe(
      'Enter your phone number.',
    )
    expect(onRequestCode).not.toHaveBeenCalled()

    typeValue(getByLabel(dialog, 'Phone number'), '+14155552671')
    submitForm(dialog.querySelector('form')!)

    await waitFor(() => {
      expect(dialog.textContent).toContain(`Enter the verification code sent to ${masked}.`)
    })
    expect(onRequestCode).toHaveBeenCalledWith({ phone: '+14155552671' })

    const resendBtn = dialog.querySelector<HTMLButtonElement>(
      '[data-mol-id="phone-verification-resend"]',
    )
    expect(resendBtn?.disabled).toBe(true)
    expect(resendBtn?.textContent?.trim()).toBe('Resend in 30s')

    // Entering 6 digits auto-submits confirmation and closes modal
    typeValue(getByLabel(dialog, 'Verification code'), '123456')

    await waitFor(() => {
      expect(onConfirmCode).toHaveBeenCalledWith({ code: '123456', phone: '+14155552671' })
      expect(onVerified).toHaveBeenCalledWith('+14155552671')
    })
    await waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeNull()
    })
  })

  it('requires password and two-factor re-authentication when changing a verified phone', async () => {
    const onRequestCode = vi.fn(async ({ phone }: { phone: string }) => ({ phone }))
    const { container } = render(PhoneVerification, {
      phone: '+14155550001',
      verified: true,
      requirePasswordOnChange: true,
      requireTwoFactorOnChange: true,
      onRequestCode,
    })

    expect(
      container.querySelector('[data-mol-id="phone-verification-status"]')?.textContent?.trim(),
    ).toBe('Verified')
    clickEl(getButton(container, 'Change phone'))
    const dialog = getDialog('Change phone number')

    const form = dialog.querySelector('form')!
    typeValue(getByLabel(dialog, 'Phone number'), '+14155550002')
    submitForm(form)
    expect(dialog.querySelector('[role="alert"]')?.textContent?.trim()).toBe(
      'Enter your current password.',
    )

    typeValue(getByLabel(dialog, 'Current password'), 'secret-pw')
    submitForm(form)
    expect(dialog.querySelector('[role="alert"]')?.textContent?.trim()).toBe(
      'Enter your two-factor code.',
    )

    typeValue(getByLabel(dialog, 'Two-factor code'), '654321')
    submitForm(form)

    await waitFor(() => {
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
    render(PhoneVerificationModal, {
      open: true,
      onClose,
      autoSubmitCode: false,
      onVerified,
    })

    const dialog = getDialog('Verify phone number')
    typeValue(getByLabel(dialog, 'Phone number'), '+14155550003')
    submitForm(dialog.querySelector('form')!)

    await waitFor(() => {
      expect(dialog.querySelector('[role="alert"]')?.textContent?.trim()).toBe(
        'Rate limit exceeded.',
      )
    })

    submitForm(dialog.querySelector('form')!)
    await waitFor(() => {
      expect(getByLabel(dialog, 'Verification code')).toBeTruthy()
    })
    expect(http.post).toHaveBeenCalledWith('/api/phone-verification/request', {
      phone: '+14155550003',
    })

    const codeInput = getByLabel(dialog, 'Verification code')
    typeValue(codeInput, '777888')
    submitForm(codeInput.closest('form')!)

    await waitFor(() => {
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

    render(PhoneVerificationModal, {
      open: true,
      onClose,
      autoSubmitCode: false,
      onRequestCode,
      onConfirmCode,
    })

    const dialog = getDialog('Verify phone number')
    typeValue(getByLabel(dialog, 'Phone number'), '+14155552671')
    submitForm(dialog.querySelector('form')!)

    await waitFor(() => {
      expect(dialog.querySelector('[role="alert"]')?.textContent?.trim()).toBe(
        'Enter a valid phone number.',
      )
    })

    submitForm(dialog.querySelector('form')!)
    await waitFor(() => {
      expect(dialog.querySelector('[role="alert"]')?.textContent?.trim()).toBe(
        'Could not send verification code.',
      )
    })

    submitForm(dialog.querySelector('form')!)
    await waitFor(() => {
      expect(getByLabel(dialog, 'Verification code')).toBeTruthy()
    })

    const codeInput = getByLabel(dialog, 'Verification code')
    typeValue(codeInput, '123456')
    submitForm(codeInput.closest('form')!)

    await waitFor(() => {
      expect(dialog.querySelector('[role="alert"]')?.textContent?.trim()).toBe(
        'Verification code expired.',
      )
    })

    submitForm(codeInput.closest('form')!)
    await waitFor(() => {
      expect(dialog.querySelector('[role="alert"]')?.textContent?.trim()).toBe(
        'Could not verify code.',
      )
    })
  })

  it('preserves server-normalized phone number when navigating back from code step', async () => {
    const onRequestCode = vi.fn(async () => ({ phone: '+14155552671' }))
    const onClose = vi.fn()

    render(PhoneVerificationModal, {
      open: true,
      onClose,
      autoSubmitCode: false,
      onRequestCode,
    })

    const dialog = getDialog('Verify phone number')
    typeValue(getByLabel(dialog, 'Phone number'), '415-555-2671')
    submitForm(dialog.querySelector('form')!)

    await waitFor(() => {
      expect(dialog.textContent).toContain('Enter the verification code sent to +14155552671.')
    })
    expect(onRequestCode).toHaveBeenCalledWith({ phone: '415-555-2671' })

    clickEl(getButton(dialog, 'Back'))
    expect(getByLabel(dialog, 'Phone number').value).toBe('+14155552671')

    submitForm(dialog.querySelector('form')!)
    await waitFor(() => {
      expect(onRequestCode).toHaveBeenLastCalledWith({ phone: '+14155552671' })
    })
  })
})
