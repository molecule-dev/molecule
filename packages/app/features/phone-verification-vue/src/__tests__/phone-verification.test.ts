// @vitest-environment jsdom

import '@molecule/app-framework-conformance/ui/setup'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type VNodeChild } from 'vue'

import { HttpError } from '@molecule/app-http'
import type * as AppVue from '@molecule/app-vue'

import { PhoneVerification } from '../PhoneVerification.js'
import { PhoneVerificationModal } from '../PhoneVerificationModal.js'

const http = vi.hoisted(() => ({ post: vi.fn() }))

vi.mock('@molecule/app-vue', async (importOriginal) => ({
  ...(await importOriginal<typeof AppVue>()),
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

const disposers: Array<() => void> = []

/**
 * Mounts a render function into a fresh jsdom host and tracks cleanup.
 *
 * @param render - Vue render function returning the tree under test.
 * @returns The mounted host element.
 */
async function mount(render: () => VNodeChild): Promise<HTMLElement> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({ render })
  app.mount(host)
  disposers.push(() => {
    app.unmount()
    host.remove()
  })
  await nextTick()
  return host
}

/**
 * Finds a single DOM element matching `selector` within `root`, throwing if absent.
 *
 * @param selector - CSS selector.
 * @param root - Optional query root (defaults to `document`).
 * @returns The matched element.
 */
function find<T extends Element>(selector: string, root: ParentNode = document): T {
  const el = root.querySelector<T>(selector)
  if (!el) throw new Error(`Missing ${selector}`)
  return el
}

/**
 * Finds an input element by its associated `<label>` text within `root`.
 *
 * @param label - Exact trimmed label text.
 * @param root - Optional query root (defaults to `document`).
 * @returns The labeled input element.
 */
function inputByLabel(label: string, root: ParentNode = document): HTMLInputElement {
  const labelEl = Array.from(root.querySelectorAll('label')).find(
    (el) => el.textContent?.trim() === label,
  )
  const id = labelEl?.getAttribute('for')
  if (!id) throw new Error(`Missing label "${label}"`)
  const input = root.querySelector<HTMLInputElement>(`#${CSS.escape(id)}`)
  if (!input) throw new Error(`Missing input #${id} for "${label}"`)
  return input
}

/**
 * Finds a button by visible text or `aria-label` within `root`.
 *
 * @param name - Exact trimmed button text or `aria-label`.
 * @param root - Optional query root (defaults to `document`).
 * @returns The matched button element.
 */
function buttonByName(name: string, root: ParentNode = document): HTMLButtonElement {
  const btn = Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find(
    (el) => el.textContent?.trim() === name || el.getAttribute('aria-label') === name,
  )
  if (!btn) throw new Error(`Missing button "${name}"`)
  return btn
}

/**
 * Updates an input's value and dispatches a bubbling `input` event.
 *
 * @param input - The target input element.
 * @param value - The next value to enter.
 */
async function enter(input: HTMLInputElement, value: string): Promise<void> {
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await nextTick()
}

/**
 * Dispatches a cancelable submit event on the enclosing form.
 *
 * @param form - The target form element.
 */
async function submit(form: HTMLFormElement): Promise<void> {
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await nextTick()
}

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  vi.resetAllMocks()
})

describe('@molecule/app-phone-verification-vue', () => {
  it('renders unverified state and completes two-step verification with auto-submit', async () => {
    const onRequestCode = vi.fn(async ({ phone }: { phone: string }) => ({
      phone,
      maskedPhone: '+14•••••2671',
      resendAfterSeconds: 30,
    }))
    const onConfirmCode = vi.fn(async ({ phone }: { phone: string }) => ({ verified: true, phone }))
    const onVerified = vi.fn()

    await mount(() =>
      h(
        PhoneVerification,
        {
          onRequestCode,
          onConfirmCode,
          onVerified,
        },
        () => h('p', { 'data-testid': 'extra-help' }, 'Used for account recovery.'),
      ),
    )

    expect(find('[data-mol-id="phone-verification-value"]').textContent).toBe('Not set')
    expect(find('[data-testid="extra-help"]').textContent).toBe('Used for account recovery.')
    buttonByName('Verify phone').click()
    await nextTick()

    const dialog = find<HTMLElement>('[role="dialog"]')
    expect(dialog.querySelector('h2')?.textContent).toBe('Verify phone number')

    // Empty submit surfaces inline validation without calling handler
    await submit(find<HTMLFormElement>('form', dialog))
    expect(find('[role="alert"]', dialog).textContent).toBe('Enter your phone number.')
    expect(onRequestCode).not.toHaveBeenCalled()

    await enter(inputByLabel('Phone number', dialog), '+14155552671')
    await submit(find<HTMLFormElement>('form', dialog))

    await vi.waitFor(() => {
      expect(dialog.textContent).toContain('Enter the verification code sent to +14•••••2671.')
    })
    expect(onRequestCode).toHaveBeenCalledWith({ phone: '+14155552671' })

    // Entering 6 digits auto-submits confirmation and closes modal
    await enter(inputByLabel('Verification code', dialog), '123456')

    await vi.waitFor(() => {
      expect(onConfirmCode).toHaveBeenCalledWith({ code: '123456', phone: '+14155552671' })
      expect(onVerified).toHaveBeenCalledWith('+14155552671')
    })
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull())
  })

  it('requires password and two-factor re-authentication when changing a verified phone', async () => {
    const onRequestCode = vi.fn(async ({ phone }: { phone: string }) => ({ phone }))

    await mount(() =>
      h(PhoneVerification, {
        phone: '+14155550001',
        verified: true,
        requirePasswordOnChange: true,
        requireTwoFactorOnChange: true,
        onRequestCode,
      }),
    )

    expect(find('[data-mol-id="phone-verification-status"]').textContent).toBe('Verified')
    buttonByName('Change phone').click()
    await nextTick()

    const dialog = find<HTMLElement>('[role="dialog"]')
    expect(dialog.querySelector('h2')?.textContent).toBe('Change phone number')

    await enter(inputByLabel('Phone number', dialog), '+14155550002')
    await submit(find<HTMLFormElement>('form', dialog))
    expect(find('[role="alert"]', dialog).textContent).toBe('Enter your current password.')

    await enter(inputByLabel('Current password', dialog), 'secret-pw')
    await submit(find<HTMLFormElement>('form', dialog))
    expect(find('[role="alert"]', dialog).textContent).toBe('Enter your two-factor code.')

    await enter(inputByLabel('Two-factor code', dialog), '654321')
    await submit(find<HTMLFormElement>('form', dialog))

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

    await mount(() =>
      h(PhoneVerificationModal, {
        open: true,
        onClose,
        autoSubmitCode: false,
        onVerified,
      }),
    )

    const dialog = find<HTMLElement>('[role="dialog"]')
    await enter(inputByLabel('Phone number', dialog), '+14155550003')
    await submit(find<HTMLFormElement>('form', dialog))

    await vi.waitFor(() => {
      expect(find('[role="alert"]', dialog).textContent).toBe('Rate limit exceeded.')
    })

    await submit(find<HTMLFormElement>('form', dialog))
    await vi.waitFor(() => {
      expect(inputByLabel('Verification code', dialog)).toBeTruthy()
    })
    expect(http.post).toHaveBeenCalledWith('/api/phone-verification/request', {
      phone: '+14155550003',
    })

    await enter(inputByLabel('Verification code', dialog), '777888')
    await submit(find<HTMLFormElement>('form', dialog))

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

    await mount(() =>
      h(PhoneVerificationModal, {
        open: true,
        onClose,
        autoSubmitCode: false,
        onRequestCode,
        onConfirmCode,
      }),
    )

    const dialog = find<HTMLElement>('[role="dialog"]')
    await enter(inputByLabel('Phone number', dialog), '+14155552671')
    await submit(find<HTMLFormElement>('form', dialog))

    await vi.waitFor(() => {
      expect(find('[role="alert"]', dialog).textContent).toBe('Enter a valid phone number.')
    })

    await submit(find<HTMLFormElement>('form', dialog))
    await vi.waitFor(() => {
      expect(find('[role="alert"]', dialog).textContent).toBe('Could not send verification code.')
    })

    await submit(find<HTMLFormElement>('form', dialog))
    await vi.waitFor(() => {
      expect(inputByLabel('Verification code', dialog)).toBeTruthy()
    })

    await enter(inputByLabel('Verification code', dialog), '123456')
    await submit(find<HTMLFormElement>('form', dialog))

    await vi.waitFor(() => {
      expect(find('[role="alert"]', dialog).textContent).toBe('Verification code expired.')
    })

    await submit(find<HTMLFormElement>('form', dialog))
    await vi.waitFor(() => {
      expect(find('[role="alert"]', dialog).textContent).toBe('Could not verify code.')
    })
  })

  it('preserves server-normalized phone number when navigating back from code step', async () => {
    const onRequestCode = vi.fn(async () => ({ phone: '+14155552671' }))
    const onClose = vi.fn()

    await mount(() =>
      h(PhoneVerificationModal, {
        open: true,
        onClose,
        autoSubmitCode: false,
        onRequestCode,
      }),
    )

    const dialog = find<HTMLElement>('[role="dialog"]')
    await enter(inputByLabel('Phone number', dialog), '415-555-2671')
    await submit(find<HTMLFormElement>('form', dialog))

    await vi.waitFor(() => {
      expect(dialog.textContent).toContain('Enter the verification code sent to +14155552671.')
    })
    expect(onRequestCode).toHaveBeenCalledWith({ phone: '415-555-2671' })

    buttonByName('Back', dialog).click()
    await nextTick()
    expect(inputByLabel('Phone number', dialog).value).toBe('+14155552671')

    await submit(find<HTMLFormElement>('form', dialog))
    await vi.waitFor(() => {
      expect(onRequestCode).toHaveBeenLastCalledWith({ phone: '+14155552671' })
    })
  })
})
