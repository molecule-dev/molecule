// @vitest-environment jsdom

import '@angular/compiler'
import '@molecule/app-framework-conformance/ui/setup'
import {
  ChangeDetectionStrategy,
  Component,
  createComponent,
  provideZonelessChangeDetection,
} from '@angular/core'
import { createApplication } from '@angular/platform-browser'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as AppAngular from '@molecule/app-angular'
import { provideDomPlacement } from '@molecule/app-angular'
import { HttpError } from '@molecule/app-http'

import { PhoneVerification, PhoneVerificationModal } from '../index.js'

const seams = vi.hoisted(() => ({
  http: { post: vi.fn() },
}))

vi.mock('@molecule/app-angular', async (importOriginal) => ({
  ...(await importOriginal<typeof AppAngular>()),
  useHttpClient: () => seams.http,
}))

const destroyMounted: Array<() => void> = []
let hostNumber = 0

beforeEach(() => {
  seams.http.post.mockResolvedValue({ data: {} })
})

afterEach(() => {
  for (const destroy of destroyMounted.splice(0)) destroy()
  document.body.innerHTML = ''
  vi.resetAllMocks()
})

async function mount(template: string, inputs: Record<string, unknown> = {}) {
  const Host = Component({
    selector: `mol-phone-verification-host-${hostNumber++}`,
    standalone: true,
    changeDetection: ChangeDetectionStrategy.Eager,
    imports: [PhoneVerification, PhoneVerificationModal],
    template,
  })(
    class PhoneVerificationTestHost {
      props = inputs
    },
  )
  const app = await createApplication({
    providers: [provideZonelessChangeDetection(), provideDomPlacement()],
  })
  const ref = createComponent(Host, { environmentInjector: app.injector })
  const host = ref.location.nativeElement as HTMLElement
  document.body.appendChild(host)
  app.attachView(ref.hostView)
  destroyMounted.push(() => {
    app.destroy()
    host.remove()
  })
  const flush = async (): Promise<void> => {
    app.tick()
    for (let i = 0; i < 3; i++) await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
    app.tick()
  }
  await flush()
  return { host, flush, ref, app }
}

function find<T extends HTMLElement>(selector: string, root: ParentNode = document): T {
  const node = root.querySelector<T>(selector)
  if (!node) throw new Error(`Missing element: ${selector}`)
  return node
}

function buttonByText(label: string, root: ParentNode = document): HTMLButtonElement {
  const found = [...root.querySelectorAll<HTMLButtonElement>('button')].find(
    (btn) => btn.textContent?.trim() === label,
  )
  if (!found) throw new Error(`Missing button: ${label}`)
  return found
}

function inputByLabel(label: string, root: ParentNode = document): HTMLInputElement {
  const labelEl = [...root.querySelectorAll<HTMLLabelElement>('label')].find(
    (el) => el.textContent?.trim() === label,
  )
  const htmlFor = labelEl?.getAttribute('for')
  if (!htmlFor) throw new Error(`Missing label: ${label}`)
  const el = root.querySelector<HTMLInputElement>(`#${CSS.escape(htmlFor)}`)
  if (!el) throw new Error(`Missing input #${htmlFor} for label "${label}"`)
  return el
}

function dialogTitle(dialog: HTMLElement): string | null {
  const labelledBy = dialog.getAttribute('aria-labelledby')
  if (labelledBy) {
    return dialog.querySelector(`#${CSS.escape(labelledBy)}`)?.textContent?.trim() ?? null
  }
  return dialog.getAttribute('aria-label')
}

function fill(input: HTMLInputElement, value: string): void {
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('@molecule/app-phone-verification-angular', () => {
  it('renders unverified state and completes two-step verification with auto-submit', async () => {
    const onRequestCode = vi.fn(async ({ phone }: { phone: string }) => ({
      phone,
      maskedPhone: '+14•••••2671',
      resendAfterSeconds: 30,
    }))
    const onConfirmCode = vi.fn(async ({ phone }: { phone: string }) => ({
      verified: true,
      phone,
    }))
    const onVerified = vi.fn()

    const { flush } = await mount(
      `
      <mol-phone-verification
        [onRequestCode]="props['onRequestCode']"
        [onConfirmCode]="props['onConfirmCode']"
        [onVerified]="props['onVerified']"
      >
        <p data-testid="extra-help">Used for account recovery.</p>
      </mol-phone-verification>
    `,
      { onRequestCode, onConfirmCode, onVerified },
    )

    expect(find('[data-mol-id="phone-verification-value"]').textContent?.trim()).toBe('Not set')
    expect(find('[data-testid="extra-help"]')).toBeTruthy()
    buttonByText('Verify phone').click()
    await flush()

    const dialog = find('[role="dialog"]')
    expect(dialogTitle(dialog)).toBe('Verify phone number')

    // Empty submit surfaces inline validation without calling handler
    buttonByText('Send code', dialog).click()
    await flush()
    expect(find('[role="alert"]', dialog).textContent?.trim()).toBe('Enter your phone number.')
    expect(onRequestCode).not.toHaveBeenCalled()

    fill(inputByLabel('Phone number', dialog), '+14155552671')
    await flush()
    buttonByText('Send code', dialog).click()
    await flush()

    expect(dialog.textContent).toContain('Enter the verification code sent to +14•••••2671.')
    expect(onRequestCode).toHaveBeenCalledWith({ phone: '+14155552671' })
    const resendButton = find<HTMLButtonElement>(
      '[data-mol-id="phone-verification-resend"]',
      dialog,
    )
    expect(resendButton.disabled).toBe(true)
    expect(resendButton.textContent?.trim()).toBe('Resend in 30s')

    // Entering 6 digits auto-submits confirmation and closes modal
    fill(inputByLabel('Verification code', dialog), '123456')
    await flush()

    expect(onConfirmCode).toHaveBeenCalledWith({ code: '123456', phone: '+14155552671' })
    expect(onVerified).toHaveBeenCalledWith('+14155552671')
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it('requires password and two-factor re-authentication when changing a verified phone', async () => {
    const onRequestCode = vi.fn(async ({ phone }: { phone: string }) => ({ phone }))

    const { flush } = await mount(
      `
      <mol-phone-verification
        phone="+14155550001"
        [verified]="true"
        [requirePasswordOnChange]="true"
        [requireTwoFactorOnChange]="true"
        [onRequestCode]="props['onRequestCode']"
      ></mol-phone-verification>
    `,
      { onRequestCode },
    )

    expect(find('[data-mol-id="phone-verification-status"]').textContent?.trim()).toBe('Verified')
    buttonByText('Change phone').click()
    await flush()

    const dialog = find('[role="dialog"]')
    expect(dialogTitle(dialog)).toBe('Change phone number')

    fill(inputByLabel('Phone number', dialog), '+14155550002')
    await flush()
    buttonByText('Send code', dialog).click()
    await flush()
    expect(find('[role="alert"]', dialog).textContent?.trim()).toBe('Enter your current password.')

    fill(inputByLabel('Current password', dialog), 'secret-pw')
    await flush()
    buttonByText('Send code', dialog).click()
    await flush()
    expect(find('[role="alert"]', dialog).textContent?.trim()).toBe('Enter your two-factor code.')

    fill(inputByLabel('Two-factor code', dialog), '654321')
    await flush()
    buttonByText('Send code', dialog).click()
    await flush()

    expect(onRequestCode).toHaveBeenCalledWith({
      phone: '+14155550002',
      currentPassword: 'secret-pw',
      twoFactorCode: '654321',
    })
  })

  it('uses default HTTP endpoints when custom callbacks are omitted and surfaces server errors', async () => {
    const reqConfig = { url: '/api/phone-verification/request', method: 'POST' as const }
    seams.http.post.mockRejectedValueOnce(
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
    seams.http.post.mockResolvedValueOnce({ data: { phone: '+14155550003' } })
    seams.http.post.mockResolvedValueOnce({ data: { verified: true, phone: '+14155550003' } })

    const onClose = vi.fn()
    const onVerified = vi.fn()

    const { flush } = await mount(
      `
      <mol-phone-verification-modal
        [open]="true"
        [onClose]="props['onClose']"
        [autoSubmitCode]="false"
        [onVerified]="props['onVerified']"
      ></mol-phone-verification-modal>
    `,
      { onClose, onVerified },
    )

    const dialog = find('[role="dialog"]')
    fill(inputByLabel('Phone number', dialog), '+14155550003')
    await flush()
    buttonByText('Send code', dialog).click()
    await flush()

    expect(find('[role="alert"]', dialog).textContent?.trim()).toBe('Rate limit exceeded.')

    buttonByText('Send code', dialog).click()
    await flush()
    expect(inputByLabel('Verification code', dialog)).toBeTruthy()
    expect(seams.http.post).toHaveBeenCalledWith('/api/phone-verification/request', {
      phone: '+14155550003',
    })

    fill(inputByLabel('Verification code', dialog), '777888')
    await flush()
    buttonByText('Verify code', dialog).click()
    await flush()

    expect(seams.http.post).toHaveBeenCalledWith('/api/phone-verification/confirm', {
      code: '777888',
      phone: '+14155550003',
    })
    expect(onVerified).toHaveBeenCalledWith('+14155550003')
    expect(onClose).toHaveBeenCalled()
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

    const { flush } = await mount(
      `
      <mol-phone-verification-modal
        [open]="true"
        [onClose]="props['onClose']"
        [autoSubmitCode]="false"
        [onRequestCode]="props['onRequestCode']"
        [onConfirmCode]="props['onConfirmCode']"
      ></mol-phone-verification-modal>
    `,
      { onClose, onRequestCode, onConfirmCode },
    )

    const dialog = find('[role="dialog"]')
    fill(inputByLabel('Phone number', dialog), '+14155552671')
    await flush()
    buttonByText('Send code', dialog).click()
    await flush()

    expect(find('[role="alert"]', dialog).textContent?.trim()).toBe('Enter a valid phone number.')

    buttonByText('Send code', dialog).click()
    await flush()
    expect(find('[role="alert"]', dialog).textContent?.trim()).toBe(
      'Could not send verification code.',
    )

    buttonByText('Send code', dialog).click()
    await flush()
    expect(inputByLabel('Verification code', dialog)).toBeTruthy()

    fill(inputByLabel('Verification code', dialog), '123456')
    await flush()
    buttonByText('Verify code', dialog).click()
    await flush()

    expect(find('[role="alert"]', dialog).textContent?.trim()).toBe('Verification code expired.')

    buttonByText('Verify code', dialog).click()
    await flush()
    expect(find('[role="alert"]', dialog).textContent?.trim()).toBe('Could not verify code.')
  })

  it('preserves server-normalized phone number when navigating back from code step', async () => {
    const onRequestCode = vi.fn(async () => ({ phone: '+14155552671' }))
    const onClose = vi.fn()

    const { flush } = await mount(
      `
      <mol-phone-verification-modal
        [open]="true"
        [onClose]="props['onClose']"
        [autoSubmitCode]="false"
        [onRequestCode]="props['onRequestCode']"
      ></mol-phone-verification-modal>
    `,
      { onClose, onRequestCode },
    )

    const dialog = find('[role="dialog"]')
    fill(inputByLabel('Phone number', dialog), '415-555-2671')
    await flush()
    buttonByText('Send code', dialog).click()
    await flush()

    expect(dialog.textContent).toContain('Enter the verification code sent to +14155552671.')
    expect(onRequestCode).toHaveBeenCalledWith({ phone: '415-555-2671' })

    buttonByText('Back', dialog).click()
    await flush()
    expect(inputByLabel('Phone number', dialog).value).toBe('+14155552671')

    buttonByText('Send code', dialog).click()
    await flush()
    expect(onRequestCode).toHaveBeenLastCalledWith({ phone: '+14155552671' })
  })
})
