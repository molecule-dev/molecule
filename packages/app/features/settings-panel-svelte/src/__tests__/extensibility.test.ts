// @vitest-environment jsdom

import type { Component } from 'svelte'
import { flushSync, mount, unmount } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setIconSet } from '@molecule/app-icons'
import { iconSet } from '@molecule/app-icons-molecule'
import { setClassMap } from '@molecule/app-ui'
import { classMap } from '@molecule/app-ui-tailwind'

import { AccountSection, AuthSection, DevicesSection, TiersUpgradeSection } from '../index.js'
import { NotificationsSection } from '../notifications.js'
import AccountChildrenHost from './AccountChildrenHost.svelte'
import AccountLogoutHost from './AccountLogoutHost.svelte'
import CustomTiersCardList from './CustomTiersCardList.svelte'
import CustomTiersHost from './CustomTiersHost.svelte'
import CustomTiersModalOpenerHost from './CustomTiersModalOpenerHost.svelte'
import LogOutDeleteHost from './LogOutDeleteHost.svelte'
import { createPropBag } from './prop-bag.svelte.js'

const { http, logout, navigate, enablePush, disablePush, changePassword } = vi.hoisted(() => ({
  http: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
  logout: vi.fn(),
  navigate: vi.fn(),
  enablePush: vi.fn(),
  disablePush: vi.fn(),
  changePassword: vi.fn(),
}))

vi.mock('@molecule/app-svelte', async (importOriginal) => {
  const { readable } = await import('svelte/store')
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    useAuth: () => ({
      user: readable({ id: 'user-1', name: 'Ada', email: 'ada@example.test' }),
      logout,
    }),
    useAuthClient: () => ({}),
    useChangePassword: () => ({
      status: readable('idle'),
      error: readable(null),
      changePassword,
      reset: vi.fn(),
    }),
    useHttpClient: () => http,
    useRouter: () => ({ navigate }),
    useProfileForm: () => ({
      formProps: { onSubmit: () => {} },
      formState: readable({ values: { name: '', email: '' }, errors: {} }),
      isSubmitting: readable(false),
      error: readable(null),
      submit: vi.fn(),
      register: () => ({ name: '', onChange: () => {}, onBlur: () => {} }),
    }),
    useTranslation: () => ({
      t: (key: string, values?: Record<string, unknown>, options?: { defaultValue?: string }) =>
        (options?.defaultValue ?? key).replace(/\{\{(\w+)\}\}/g, (_, k: string) =>
          values && k in values ? String(values[k]) : `{{${k}}}`,
        ),
    }),
  }
})

vi.mock('@molecule/app-svelte/push', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  usePush: () => ({}),
}))

vi.mock('@molecule/app-push', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readCurrentDevicePushEnabled: async () => false,
  enablePushOnCurrentDevice: enablePush,
  disablePushOnCurrentDevice: disablePush,
}))

const mounted: Array<{ instance: ReturnType<typeof mount>; container: HTMLElement }> = []

function deferred<T = void>(): {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
} {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function render<Props extends object>(
  component: Component<Props>,
  props?: NoInfer<Props>,
): { container: HTMLElement; bag: Props; dispose: () => Promise<void> } {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const bag = createPropBag((props ?? {}) as Props)
  const instance = mount(component, { target: container, props: bag })
  flushSync()
  const entry = { instance, container }
  mounted.push(entry)
  const dispose = async (): Promise<void> => {
    const idx = mounted.indexOf(entry)
    if (idx !== -1) mounted.splice(idx, 1)
    await unmount(instance)
    container.remove()
  }
  return { container, bag, dispose }
}

function queryByLabel(root: ParentNode, labelText: string): HTMLInputElement | null {
  const labels = [...root.querySelectorAll('label')]
  const match = labels.find((el) => el.textContent?.replace(/\*$/, '').trim() === labelText)
  const id = match?.getAttribute('for')
  if (id) {
    const el = document.getElementById(id)
    if (el instanceof HTMLInputElement) return el
  }
  const nested = match?.querySelector('input')
  if (nested instanceof HTMLInputElement) return nested
  return null
}

function getByLabel(root: ParentNode, labelText: string): HTMLInputElement {
  const found = queryByLabel(root, labelText)
  if (!found) throw new Error(`No labeled input "${labelText}"`)
  return found
}

function queryButtons(root: ParentNode, name: string): HTMLButtonElement[] {
  return [...root.querySelectorAll('button')].filter(
    (btn) => btn.textContent?.trim() === name || btn.getAttribute('aria-label') === name,
  )
}

function getButton(root: ParentNode, name: string): HTMLButtonElement {
  const matches = queryButtons(root, name)
  if (matches.length === 0) throw new Error(`No button "${name}"`)
  return matches[0]
}

function getDialog(): HTMLElement {
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')
  if (!dialog) throw new Error('No open dialog')
  return dialog
}

function typeValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set
  if (setter) setter.call(input, value)
  else input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
  flushSync()
}

function blurInput(input: HTMLInputElement): void {
  input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
  flushSync()
}

function submitForm(form: HTMLFormElement): void {
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  flushSync()
}

function clickEl(el: HTMLElement): void {
  el.click()
  flushSync()
}

function waitFor(assertion: () => void): Promise<void> {
  return vi.waitFor(() => {
    flushSync()
    assertion()
  })
}

beforeEach(() => {
  setIconSet(iconSet)
  setClassMap(classMap)
  http.get.mockResolvedValue({ data: {} })
})

afterEach(async () => {
  for (const { instance, container } of mounted.splice(0)) {
    await unmount(instance)
    container.remove()
  }
  document.body.innerHTML = ''
  vi.resetAllMocks()
})

describe('settings panel extensibility', () => {
  it('LogOutDeleteSection awaits onAfterLogout, supports custom onLogout and redirectTo', async () => {
    const afterGate = deferred<void>()
    const onLogout = vi.fn().mockResolvedValue(undefined)
    const onAfterLogout = vi.fn().mockReturnValue(afterGate.promise)
    const onClose = vi.fn()

    render(LogOutDeleteHost, {
      onClose,
      onLogout,
      onAfterLogout,
      redirectTo: '/',
      showDelete: false,
    })

    expect(queryButtons(document, 'Delete account')).toHaveLength(0)
    clickEl(getButton(document, 'Sign out'))

    await waitFor(() => expect(onAfterLogout).toHaveBeenCalledTimes(1))
    expect(onLogout).toHaveBeenCalledTimes(1)
    expect(logout).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(navigate).not.toHaveBeenCalled()

    afterGate.resolve()
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(navigate).toHaveBeenCalledWith('/')
  })

  it('LogOutDeleteSection enforces typed confirmation, deletePasswordField, and custom onDelete', async () => {
    const onDelete = vi.fn().mockResolvedValue(undefined)
    const onAfterLogout = vi.fn().mockResolvedValue(undefined)
    const onAfterDelete = vi.fn().mockResolvedValue(undefined)
    const onClose = vi.fn()

    const first = render(LogOutDeleteHost, {
      onClose,
      confirmText: 'alice',
      confirmNormalizer: (v: string) => v.trim().toLowerCase(),
      deletePasswordField: 'currentPassword',
      requireTwoFactorOnDelete: true,
      redirectTo: '/',
    })

    clickEl(getButton(document, 'Delete account'))
    const dialog = getDialog()
    const confirmInput = getByLabel(dialog, 'Type alice to confirm')
    const passwordInput = getByLabel(dialog, 'Password')
    const codeInput = getByLabel(dialog, 'Authentication code')
    const form = passwordInput.closest('form')!

    typeValue(confirmInput, 'bob')
    typeValue(passwordInput, 'secret-pw')
    typeValue(codeInput, '123456')
    submitForm(form)

    await waitFor(() => expect(dialog.querySelector('[role="alert"]')).toBeTruthy())
    expect(http.delete).not.toHaveBeenCalled()

    typeValue(confirmInput, '  ALICE ')
    submitForm(form)

    await waitFor(() =>
      expect(http.delete).toHaveBeenCalledExactlyOnceWith('/api/users/user-1', {
        data: { currentPassword: 'secret-pw', twoFactorCode: '123456' },
      }),
    )
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'))

    await first.dispose()
    vi.clearAllMocks()

    render(LogOutDeleteHost, {
      onClose,
      confirmText: 'alice',
      onDelete,
      onAfterLogout,
      onAfterDelete,
      redirectTo: '/',
    })

    clickEl(getButton(document, 'Delete account'))
    const d2 = getDialog()
    typeValue(getByLabel(d2, 'Type alice to confirm'), 'alice')
    const pw2 = getByLabel(d2, 'Password')
    typeValue(pw2, 'pw-2')
    submitForm(pw2.closest('form')!)

    await waitFor(() =>
      expect(onDelete).toHaveBeenCalledExactlyOnceWith({
        userId: 'user-1',
        password: 'pw-2',
        confirmation: 'alice',
      }),
    )
    expect(http.delete).not.toHaveBeenCalled()
    await waitFor(() => expect(onAfterDelete).toHaveBeenCalledTimes(1))
    expect(onAfterLogout).not.toHaveBeenCalled()
  })

  it('AuthSection blocks closing recovery codes until acknowledged and supports password-gated setup + 2FA password change', async () => {
    const onChangePassword = vi.fn().mockResolvedValue(undefined)
    http.post
      .mockResolvedValueOnce({ data: { secret: 'SECRET-KEY' } })
      .mockResolvedValueOnce({ data: { recoveryCodes: ['REC-1', 'REC-2'] } })

    render(AuthSection, {
      requirePasswordForTwoFactorSetup: true,
      requireRecoveryAck: true,
      requireTwoFactorOnPasswordChange: 'when-enabled',
      onChangePassword,
    })

    clickEl(getButton(document, 'Enable'))
    const setupDialog = getDialog()
    const setupPw = getByLabel(setupDialog, 'Current password')
    typeValue(setupPw, 'my-pass')
    submitForm(setupPw.closest('form')!)

    await waitFor(() =>
      expect(http.post).toHaveBeenCalledWith('/api/users/user-1/verify-two-factor', {
        action: 'setup',
        password: 'my-pass',
      }),
    )

    await waitFor(() => expect(getByLabel(setupDialog, 'Authentication code')).toBeTruthy())
    const tokenInput = getByLabel(setupDialog, 'Authentication code')
    typeValue(tokenInput, '123456')
    submitForm(tokenInput.closest('form')!)

    await waitFor(() => expect(setupDialog.textContent).toContain('REC-1'))
    // Cannot close via Done or modal Close button before acknowledging.
    clickEl(getButton(setupDialog, 'Done'))
    expect(setupDialog.querySelector('[role="alert"]')).toBeTruthy()
    expect(setupDialog.textContent).toContain('REC-1')

    clickEl(getButton(setupDialog, 'Close'))
    expect(setupDialog.textContent).toContain('REC-1')

    // Check acknowledgment checkbox -> now Done closes cleanly.
    const ackCheckbox = setupDialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    clickEl(ackCheckbox)
    clickEl(getButton(setupDialog, 'Done'))
    await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull())

    // Now 2FA is enabled, so Change Password requires a 2FA code.
    clickEl(getButton(document, 'Change password'))
    const pwDialog = getDialog()
    typeValue(getByLabel(pwDialog, 'Current Password'), 'old-pw')
    const newPwInput = getByLabel(pwDialog, 'New Password')
    typeValue(newPwInput, 'new-pw-1234')
    typeValue(getByLabel(pwDialog, 'Authentication code'), '654321')
    submitForm(newPwInput.closest('form')!)

    await waitFor(() =>
      expect(onChangePassword).toHaveBeenCalledExactlyOnceWith({
        currentPassword: 'old-pw',
        newPassword: 'new-pw-1234',
        twoFactorCode: '654321',
      }),
    )
    expect(changePassword).not.toHaveBeenCalled()
  })

  it('AuthSection sends 2FA password changes to PATCH /api/users/:id/password when onChangePassword is omitted', async () => {
    http.patch.mockResolvedValue({ data: { success: true } })

    render(AuthSection, {
      twoFactorEnabled: true,
      requireTwoFactorOnPasswordChange: 'when-enabled',
    })

    clickEl(getButton(document, 'Change password'))
    const pwDialog = getDialog()
    typeValue(getByLabel(pwDialog, 'Current Password'), 'old-pw')
    const newPwInput = getByLabel(pwDialog, 'New Password')
    typeValue(newPwInput, 'new-pw-1234')
    typeValue(getByLabel(pwDialog, 'Authentication code'), '654321')
    submitForm(newPwInput.closest('form')!)

    await waitFor(() =>
      expect(http.patch).toHaveBeenCalledExactlyOnceWith('/api/users/user-1/password', {
        currentPassword: 'old-pw',
        newPassword: 'new-pw-1234',
        twoFactorCode: '654321',
      }),
    )
    expect(http.post).not.toHaveBeenCalled()
  })

  it('AuthSection supports controlled twoFactorEnabled and custom 2FA handlers', async () => {
    const onTwoFactorSetup = vi.fn().mockResolvedValue({ secret: 'CUSTOM-SECRET' })
    const onTwoFactorEnable = vi.fn().mockResolvedValue({ recoveryCodes: ['CODE-A'] })
    const onTwoFactorDisable = vi.fn().mockResolvedValue(undefined)

    const { bag } = render(AuthSection, {
      twoFactorEnabled: false,
      requirePasswordForTwoFactorSetup: false,
      requirePasswordForTwoFactorDisable: false,
      onTwoFactorSetup,
      onTwoFactorEnable,
      onTwoFactorDisable,
    })

    // Controlled twoFactorEnabled skips GET /api/users/me.
    expect(http.get).not.toHaveBeenCalled()

    clickEl(getButton(document, 'Enable'))
    await waitFor(() => expect(onTwoFactorSetup).toHaveBeenCalledExactlyOnceWith({}))
    const dialog = getDialog()
    await waitFor(() => expect(getByLabel(dialog, 'Authentication code')).toBeTruthy())
    const tokenInput = getByLabel(dialog, 'Authentication code')
    typeValue(tokenInput, '111222')
    submitForm(tokenInput.closest('form')!)

    await waitFor(() =>
      expect(onTwoFactorEnable).toHaveBeenCalledExactlyOnceWith({ token: '111222' }),
    )
    await waitFor(() => expect(dialog.textContent).toContain('CODE-A'))
    clickEl(getButton(dialog, 'Done'))

    bag.twoFactorEnabled = true
    flushSync()
    clickEl(getButton(document, 'Disable'))
    const disableDialog = getDialog()
    const disableToken = getByLabel(disableDialog, 'Authentication code')
    typeValue(disableToken, '333444')
    submitForm(disableToken.closest('form')!)

    await waitFor(() =>
      expect(onTwoFactorDisable).toHaveBeenCalledExactlyOnceWith({ token: '333444' }),
    )
    expect(http.post).not.toHaveBeenCalled()
  })

  it('AccountSection supports configurable fields with built-in sensitive-field re-auth modal and custom onReauth', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined)
    const fields = [
      { name: 'firstName', label: 'First name' },
      { name: 'lastName', label: 'Last name' },
      { name: 'backupEmail', label: 'Backup email', type: 'email' as const, sensitive: true },
    ]

    const first = render(AccountChildrenHost, {
      fields,
      initialValues: {
        firstName: 'Ada',
        lastName: 'Lovelace',
        backupEmail: 'old@example.test',
      },
      onSave,
      reauthTwoFactor: true,
    })

    expect(document.querySelector('[data-testid="phone-row"]')).toBeTruthy()
    const firstInput = getByLabel(document, 'First name')
    typeValue(firstInput, 'Augusta')
    clickEl(getButton(document, 'Save'))

    // Non-sensitive edit saves immediately without re-auth modal.
    await waitFor(() =>
      expect(onSave).toHaveBeenCalledExactlyOnceWith({
        firstName: 'Augusta',
        lastName: 'Lovelace',
        backupEmail: 'old@example.test',
      }),
    )

    // Sensitive edit opens built-in Confirm Identity modal with password + 2FA.
    typeValue(getByLabel(document, 'Backup email'), 'new@example.test')
    clickEl(getButton(document, 'Save'))

    await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeTruthy())
    const reauthDialog = getDialog()
    const reauthPw = getByLabel(reauthDialog, 'Current password')
    typeValue(reauthPw, 'pw-reauth')
    typeValue(getByLabel(reauthDialog, 'Authentication code'), '112233')
    submitForm(reauthPw.closest('form')!)

    await waitFor(() =>
      expect(onSave).toHaveBeenNthCalledWith(2, {
        firstName: 'Augusta',
        lastName: 'Lovelace',
        backupEmail: 'new@example.test',
        currentPassword: 'pw-reauth',
        twoFactorCode: '112233',
      }),
    )
    await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull())

    await first.dispose()

    // Custom onReauth hook + blur saveMode.
    const onSaveCustom = vi.fn().mockResolvedValue(undefined)
    const onReauth = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ reauthToken: 'tok-99' })

    render(AccountSection, {
      fields,
      initialValues: {
        firstName: 'Ada',
        lastName: 'Lovelace',
        backupEmail: 'old@example.test',
      },
      saveMode: 'blur',
      onSave: onSaveCustom,
      onReauth,
    })

    const emailInput = getByLabel(document, 'Backup email')
    typeValue(emailInput, 'custom@example.test')
    blurInput(emailInput)
    await waitFor(() =>
      expect(onReauth).toHaveBeenCalledWith(
        ['backupEmail'],
        expect.objectContaining({ backupEmail: 'custom@example.test' }),
      ),
    )
    expect(onSaveCustom).not.toHaveBeenCalled()

    blurInput(emailInput)
    await waitFor(() =>
      expect(onSaveCustom).toHaveBeenCalledExactlyOnceWith({
        firstName: 'Ada',
        lastName: 'Lovelace',
        backupEmail: 'custom@example.test',
        reauthToken: 'tok-99',
      }),
    )
  })

  it('NotificationsSection supports onEnable, onDisable, and loadEnabled overrides', async () => {
    const loadEnabled = vi.fn().mockResolvedValue(false)
    const onEnable = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, reason: 'permission-denied' })
      .mockResolvedValueOnce(true)
    const onDisable = vi.fn().mockResolvedValue(true)
    const onToggle = vi.fn()

    const first = render(NotificationsSection, {
      loadEnabled,
      onEnable,
      onDisable,
      onToggle,
    })

    const toggle = document.querySelector<HTMLButtonElement>(
      '[role="switch"][aria-label="Push notifications"]',
    )!
    clickEl(toggle)
    await waitFor(() => expect(document.querySelector('[role="alert"]')).toBeTruthy())
    expect(enablePush).not.toHaveBeenCalled()
    expect(onToggle).not.toHaveBeenCalled()

    clickEl(toggle)
    await waitFor(() => expect(onToggle).toHaveBeenNthCalledWith(1, true))
    expect(toggle.getAttribute('aria-checked')).toBe('true')

    clickEl(toggle)
    await waitFor(() => expect(onToggle).toHaveBeenNthCalledWith(2, false))
    expect(onDisable).toHaveBeenCalledTimes(1)
    expect(disablePush).not.toHaveBeenCalled()

    await first.dispose()

    // In jsdom (no Notification/PushManager/serviceWorker), hideWhenUnsupported renders empty.
    const { container } = render(NotificationsSection, {
      enabled: false,
      hideWhenUnsupported: true,
    })
    expect(container.querySelector('section')).toBeNull()
  })

  it('DevicesSection supports built-in rename, keepRevokedVisible, showCount, showLastSeen, and custom handlers', async () => {
    const onRename = vi.fn().mockResolvedValue(undefined)
    const onRevoke = vi.fn().mockResolvedValue(undefined)
    http.get.mockResolvedValue({
      data: [
        { id: 'd1', name: 'Phone', platform: 'ios', isCurrent: true, lastSeen: '2m ago' },
        { id: 'd2', name: 'Laptop', platform: 'linux', lastSeen: '3d ago' },
      ],
    })

    render(DevicesSection, {
      allowRename: true,
      onRename,
      onRevoke,
      keepRevokedVisible: true,
      showCount: true,
      showLastSeen: true,
      headingId: 'devices-heading',
    })

    await waitFor(() => expect(document.body.textContent).toContain('Laptop'))
    expect(document.querySelector('[data-mol-id="device-count"]')?.textContent?.trim()).toBe(
      '2 devices',
    )
    expect(document.body.textContent).toContain('3d ago')
    expect(document.querySelector('h3')?.getAttribute('id')).toBe('devices-heading')
    expect(document.querySelector('section')?.getAttribute('aria-labelledby')).toBe(
      'devices-heading',
    )
    expect(document.querySelector('[data-mol-id="device"][data-device-id="d1"]')).toBeTruthy()
    expect(document.querySelector('[data-mol-id="device"][data-device-id="d2"]')).toBeTruthy()

    clickEl(getButton(document, 'Rename Phone'))
    const dialog = getDialog()
    const nameInput = getByLabel(dialog, 'Device name')
    typeValue(nameInput, '   ')
    submitForm(nameInput.closest('form')!)
    await waitFor(() =>
      expect(dialog.querySelector('[role="alert"]')?.textContent).toContain(
        'Device name is required.',
      ),
    )
    expect(onRename).not.toHaveBeenCalled()

    typeValue(nameInput, 'Work Phone')
    submitForm(nameInput.closest('form')!)

    await waitFor(() =>
      expect(onRename).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: 'd1' }),
        'Work Phone',
      ),
    )
    await waitFor(() => expect(document.body.textContent).toContain('Work Phone'))

    // Failed revoke surfaces inline error alert; retry succeeds and stays listed as "Device Revoked".
    onRevoke.mockRejectedValueOnce(new Error('Network error'))
    clickEl(getButton(document, 'Revoke Laptop'))
    clickEl(getButton(document, 'Confirm revoke Laptop'))
    await waitFor(() => expect(document.querySelector('[role="alert"]')).toBeTruthy())

    clickEl(getButton(document, 'Confirm revoke Laptop'))
    await waitFor(() => expect(onRevoke).toHaveBeenCalledTimes(2))
    expect(onRevoke).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'd2' }))
    await waitFor(() => expect(document.body.textContent).toContain('Device Revoked'))
  })

  it('TiersUpgradeSection supports cards layout and composable custom children via useTiersUpgrade', async () => {
    const onSelectTier = vi.fn().mockResolvedValue(undefined)
    const onCancel = vi.fn().mockResolvedValue(undefined)
    const tiers = [
      { planKey: 'free', name: 'Free', prices: [], features: ['10 sends/day'] },
      {
        planKey: 'pro',
        name: 'Pro',
        prices: [{ stripePriceId: 'price_pro', interval: 'month', priceLabel: '$9/mo' }],
        features: ['Unlimited sends', '5 GB storage'],
        statusNote: 'Expires Dec 31',
      },
      {
        planKey: 'enterprise',
        name: 'Enterprise',
        prices: [{ interval: 'year', priceLabel: '$99/yr' }],
        unavailable: true,
      },
    ]

    const first = render(TiersUpgradeSection, {
      layout: 'cards',
      tiers,
      currentPlanKey: 'pro',
      currentPlanName: 'Pro',
      isFree: false,
      autoRenews: false,
      onSelectTier,
      onCancel,
    })

    expect(document.body.textContent).toContain('Current')
    expect(document.body.textContent).toContain('Unlimited sends')
    expect(document.body.textContent).toContain('Expires Dec 31')

    clickEl(getButton(document, 'Downgrade'))
    await waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1))

    clickEl(getButton(document, 'Renew'))
    await waitFor(() =>
      expect(onSelectTier).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ planKey: 'pro' }),
        expect.objectContaining({ stripePriceId: 'price_pro' }),
      ),
    )

    expect(getButton(document, 'Unavailable').hasAttribute('disabled')).toBe(true)

    await first.dispose()

    // Custom composable layout reading useTiersUpgrade() from children (zero render* props).
    const { bag } = render(CustomTiersHost, {
      layout: 'custom',
      tiers,
      currentPlanKey: 'pro',
      onSelectTier,
    })

    expect(document.querySelector('[data-testid="ctx-plan"]')?.textContent).toBe('pro')
    clickEl(getButton(document, 'Custom Pro'))
    await waitFor(() => expect(onSelectTier).toHaveBeenCalledTimes(2))

    // Getter-backed context updates reactively when parent props change.
    bag.currentPlanKey = 'free'
    flushSync()
    expect(document.querySelector('[data-testid="ctx-plan"]')?.textContent).toBe('free')

    // Calling useTiersUpgrade() outside <TiersUpgradeSection> throws cleanly.
    const orphanTarget = document.createElement('div')
    document.body.appendChild(orphanTarget)
    expect(() => mount(CustomTiersCardList, { target: orphanTarget })).toThrow(
      'useTiersUpgrade must be used inside <TiersUpgradeSection>',
    )
    orphanTarget.remove()
  })

  it('AuthSection renders local QR SVG + otpauth link from keyUrl, splits enable/disable password flags, enforces minPasswordLength, and auto-submits 6-digit codes', async () => {
    const onTwoFactorSetup = vi.fn().mockResolvedValue({
      keyUrl: 'otpauth://totp/App:user@example.com?secret=JBSWY3DPEHPK3PXP&issuer=App',
      secret: 'JBSWY3DPEHPK3PXP',
    })
    const onTwoFactorEnable = vi.fn().mockResolvedValue({})
    const onTwoFactorDisable = vi.fn().mockResolvedValue(undefined)
    const onChangePassword = vi.fn().mockResolvedValue(undefined)

    const { bag } = render(AuthSection, {
      dataMolId: 'custom-auth-section',
      twoFactorEnabled: false,
      requirePasswordForTwoFactorSetup: true,
      requirePasswordForTwoFactorEnable: false,
      requirePasswordForTwoFactorDisable: true,
      autoSubmitTwoFactorCode: true,
      minPasswordLength: 8,
      onChangePassword,
      onTwoFactorSetup,
      onTwoFactorEnable,
      onTwoFactorDisable,
    })

    expect(document.querySelector('[data-mol-id="custom-auth-section"]')).toBeTruthy()

    // Inline noValidate validation + minPasswordLength in Change Password modal.
    clickEl(getButton(document, 'Change password'))
    let dialog = getDialog()
    submitForm(dialog.querySelector('form')!)
    await waitFor(() => expect(dialog.textContent).toContain('Enter your current password.'))
    typeValue(getByLabel(dialog, 'Current Password'), 'old-pass')
    typeValue(getByLabel(dialog, 'New Password'), 'short')
    submitForm(dialog.querySelector('form')!)
    await waitFor(() =>
      expect(dialog.textContent).toContain('Password must be at least 8 characters.'),
    )
    expect(onChangePassword).not.toHaveBeenCalled()
    clickEl(getButton(dialog, 'Close'))

    // Enable 2FA: password asked on setup, NOT repeated on enable verify step; QR rendered locally from keyUrl with otpauth:// link; 6-digit code auto-submits.
    clickEl(getButton(document, 'Enable'))
    dialog = getDialog()
    submitForm(dialog.querySelector('form')!)
    await waitFor(() => expect(dialog.textContent).toContain('Enter your current password.'))

    typeValue(getByLabel(dialog, 'Current password'), 'pw-once')
    submitForm(dialog.querySelector('form')!)
    await waitFor(() =>
      expect(onTwoFactorSetup).toHaveBeenCalledExactlyOnceWith({ password: 'pw-once' }),
    )

    await waitFor(() =>
      expect(dialog.querySelector('a[aria-label="Open in authenticator app"]')).toBeTruthy(),
    )
    const qrLink = dialog.querySelector<HTMLAnchorElement>(
      'a[aria-label="Open in authenticator app"]',
    )!
    expect(qrLink.getAttribute('href')).toBe(
      'otpauth://totp/App:user@example.com?secret=JBSWY3DPEHPK3PXP&issuer=App',
    )
    expect(qrLink.getAttribute('data-mol-id')).toBe('two-factor-qr-link')
    const qrImg = qrLink.querySelector('img')
    expect(qrImg?.getAttribute('src')).toMatch(/^data:image\/svg\+xml;charset=utf-8,/)
    // Password field is NOT shown again because requirePasswordForTwoFactorEnable is false.
    expect(queryByLabel(dialog, 'Current password')).toBeNull()

    // Auto-submit on 6-digit code.
    typeValue(getByLabel(dialog, 'Authentication code'), '654321')
    await waitFor(() =>
      expect(onTwoFactorEnable).toHaveBeenCalledExactlyOnceWith({ token: '654321' }),
    )

    // Disable 2FA: STILL requires password because requirePasswordForTwoFactorDisable is true.
    bag.twoFactorEnabled = true
    bag.autoSubmitTwoFactorCode = false
    flushSync()
    clickEl(getButton(document, 'Disable'))
    dialog = getDialog()
    expect(getByLabel(dialog, 'Current password')).toBeTruthy()
    typeValue(getByLabel(dialog, 'Authentication code'), '123456')
    submitForm(dialog.querySelector('form')!)
    await waitFor(() => expect(dialog.textContent).toContain('Enter your current password.'))
    expect(onTwoFactorDisable).not.toHaveBeenCalled()
  })

  it('TiersUpgradeSection supports excluded features, price/status data-mol-ids, unavailable current non-auto-renewing plan, transient doneLabel, and dataMolId', async () => {
    const onSelectTier = vi.fn().mockResolvedValue(undefined)
    const onCancel = vi.fn().mockResolvedValue(undefined)
    const tiers = [
      {
        planKey: 'free',
        name: 'Free',
        prices: [],
        features: ['10 sends/day', { label: 'Custom domains', included: false }],
        doneLabel: 'Downgraded!',
      },
      {
        planKey: 'monthly',
        name: 'Monthly',
        prices: [{ interval: 'month', priceLabel: '$5/mo' }],
        statusNote: 'Expires Jan 1',
        unavailable: true,
      },
      {
        planKey: 'yearly',
        name: 'Yearly',
        prices: [{ stripePriceId: 'price_yr', interval: 'year', priceLabel: '$50/yr' }],
        features: [{ label: 'Custom domains', included: true }],
        actionLabel: 'Purchase',
        doneLabel: 'Purchased!',
      },
    ]

    render(TiersUpgradeSection, {
      dataMolId: 'custom-billing-section',
      layout: 'cards',
      tiers,
      currentPlanKey: 'monthly',
      currentPlanName: 'Monthly',
      isFree: false,
      autoRenews: false,
      onSelectTier,
      onCancel,
    })

    expect(document.querySelector('[data-mol-id="custom-billing-section"]')).toBeTruthy()
    expect(document.querySelector('[data-mol-id="tier-price-monthly"]')?.textContent?.trim()).toBe(
      '$5/mo',
    )
    expect(document.querySelector('[data-mol-id="tier-status-monthly"]')?.textContent?.trim()).toBe(
      'Expires Jan 1',
    )
    const excluded = document.querySelector('[data-included="false"]')
    expect(excluded?.textContent).toContain('Custom domains')
    expect(excluded?.querySelector('[aria-label="Not included: Custom domains"]')).toBeTruthy()

    // Current non-auto-renewing tier marked unavailable shows disabled Unavailable button.
    const monthlyBtn = document.querySelector<HTMLButtonElement>(
      '[data-mol-id="tier-action-monthly"]',
    )
    expect(monthlyBtn?.disabled).toBe(true)
    expect(monthlyBtn?.textContent?.trim()).toBe('Unavailable')

    // Purchase shows transient doneLabel ("Purchased!").
    clickEl(getButton(document, 'Purchase'))
    await waitFor(() => expect(onSelectTier).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(getButton(document, 'Purchased!')).toBeTruthy())

    // Downgrade shows transient doneLabel ("Downgraded!").
    clickEl(getButton(document, 'Downgrade'))
    await waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(getButton(document, 'Downgraded!')).toBeTruthy())
  })

  it('TiersUpgradeSection summary and custom layouts render plan modal with renew, switch, features, statusNote, actionLabel, and unavailable states', async () => {
    const onSelectTier = vi.fn().mockResolvedValue(undefined)
    const tiers = [
      {
        planKey: 'monthly',
        name: 'Monthly',
        prices: [{ stripePriceId: 'price_mo', interval: 'month', priceLabel: '$5/mo' }],
        features: ['10 GB storage', { label: 'Priority support', included: false }],
        statusNote: 'Expires Jan 1',
      },
      {
        planKey: 'yearly',
        name: 'Yearly',
        description: 'Save 20% billed annually',
        prices: [{ stripePriceId: 'price_yr', interval: 'year', priceLabel: '$50/yr' }],
        features: ['10 GB storage', { label: 'Priority support', included: true }],
        actionLabel: 'Switch to Yearly',
      },
    ]

    const first = render(TiersUpgradeSection, {
      layout: 'summary',
      tiers,
      currentPlanKey: 'monthly',
      currentPlanName: 'Monthly',
      isFree: false,
      autoRenews: false,
      onSelectTier,
    })

    // Summary row shows current tier statusNote AND Change plan, hiding Cancel because autoRenews is false.
    expect(document.querySelector('[data-mol-id="tier-status-monthly"]')?.textContent?.trim()).toBe(
      'Expires Jan 1',
    )
    expect(queryButtons(document, 'Cancel')).toHaveLength(0)
    clickEl(getButton(document, 'Change plan'))

    const dialog = getDialog()
    expect(dialog.textContent).toContain('Save 20% billed annually')
    expect(dialog.querySelector('[aria-label="Not included: Priority support"]')).toBeTruthy()
    expect(getButton(dialog, 'Renew')).toBeTruthy()
    expect(getButton(dialog, 'Switch to Yearly')).toBeTruthy()

    clickEl(getButton(dialog, 'Switch to Yearly'))
    await waitFor(() =>
      expect(onSelectTier).toHaveBeenCalledWith(
        expect.objectContaining({ planKey: 'yearly' }),
        expect.objectContaining({ stripePriceId: 'price_yr' }),
      ),
    )

    await first.dispose()

    // Custom layout can open the modal via useTiersUpgrade().openUpgradeModal().
    const second = render(CustomTiersModalOpenerHost, {
      layout: 'custom',
      tiers,
      currentPlanKey: 'free',
      currentPlanName: 'Free',
      isFree: true,
      onSelectTier,
    })
    clickEl(getButton(document, 'Open plans'))
    const customDialog = getDialog()
    expect(customDialog).toBeTruthy()
    expect(getButton(customDialog, 'Switch to Yearly')).toBeTruthy()

    await second.dispose()

    // Dev setup with only unavailable paid tiers shows disabled Unavailable button in summary.
    const third = render(TiersUpgradeSection, {
      layout: 'summary',
      tiers: [
        {
          planKey: 'pro',
          name: 'Pro',
          prices: [{ interval: 'month', priceLabel: '$9' }],
          unavailable: true,
        },
      ],
      currentPlanKey: 'free',
      currentPlanName: 'Free',
      isFree: true,
    })
    const unavail = document.querySelector<HTMLButtonElement>('[data-mol-id="billing-unavailable"]')
    expect(unavail?.disabled).toBe(true)

    await third.dispose()

    // Non-auto-renewing paid summary with only unavailable current tier shows disabled Unavailable button and no Cancel.
    const fourth = render(TiersUpgradeSection, {
      layout: 'summary',
      tiers: [
        {
          planKey: 'pro',
          name: 'Pro',
          prices: [{ interval: 'month', priceLabel: '$9' }],
          unavailable: true,
        },
      ],
      currentPlanKey: 'pro',
      currentPlanName: 'Pro',
      isFree: false,
      autoRenews: false,
    })
    const paidUnavail = document.querySelector<HTMLButtonElement>(
      '[data-mol-id="billing-unavailable"]',
    )
    expect(paidUnavail?.disabled).toBe(true)
    expect(queryButtons(document, 'Cancel')).toHaveLength(0)

    await fourth.dispose()

    // Auto-renewing paid summary shows BOTH Change plan and Cancel.
    render(TiersUpgradeSection, {
      layout: 'summary',
      tiers,
      currentPlanKey: 'monthly',
      currentPlanName: 'Monthly',
      isFree: false,
      autoRenews: true,
      onSelectTier,
    })
    expect(getButton(document, 'Change plan')).toBeTruthy()
    expect(getButton(document, 'Cancel')).toBeTruthy()
  })

  it('AuthSection defaults password re-auth on setup/disable, always shows recovery Copy/Download, and supports regenerate', async () => {
    const onTwoFactorRegenerated = vi.fn()
    http.post
      .mockResolvedValueOnce({ data: { secret: 'DEF-SEC' } })
      .mockResolvedValueOnce({ data: { twoFactorEnabled: true, recoveryCodes: ['AA11-BB22'] } })
      .mockResolvedValueOnce({ data: { recoveryCodes: ['CC33-DD44', 'EE55-FF66'] } })

    const first = render(AuthSection, {
      allowRegenerateRecoveryCodes: true,
      onTwoFactorRegenerated,
    })

    // Default Enable prompts for current password before setup, then code (no second password).
    clickEl(getButton(document, 'Enable'))
    const setupPw = document.querySelector<HTMLInputElement>('#tf-setup-password')!
    expect(setupPw).toBeTruthy()
    typeValue(setupPw, 'my-pass')
    submitForm(setupPw.closest('form')!)

    await waitFor(() => expect(queryByLabel(document, 'Authentication code')).toBeTruthy())
    expect(document.querySelector('#tf-password')).toBeNull()
    const tokenInput = getByLabel(document, 'Authentication code')
    typeValue(tokenInput, '123456')
    submitForm(tokenInput.closest('form')!)

    // Recovery codes modal always renders Copy & Download even without requireRecoveryAck.
    await waitFor(() => expect(document.body.textContent).toContain('AA11-BB22'))
    expect(document.querySelector('[data-mol-id="two-factor-recovery-copy"]')).toBeTruthy()
    expect(document.querySelector('[data-mol-id="two-factor-recovery-download"]')).toBeTruthy()
    clickEl(getButton(document, 'Done'))

    // Regenerate recovery codes requires code + current password by default and shows fresh codes.
    clickEl(document.querySelector<HTMLElement>('[data-mol-id="two-factor-regenerate"]')!)
    typeValue(getByLabel(document, 'Authentication code'), '654321')
    const regenPw = document.querySelector<HTMLInputElement>('#tf-password')!
    expect(regenPw).toBeTruthy()
    typeValue(regenPw, 'my-pass')
    submitForm(regenPw.closest('form')!)

    await waitFor(() => expect(document.body.textContent).toContain('CC33-DD44'))
    expect(http.post).toHaveBeenNthCalledWith(3, '/api/users/user-1/verify-two-factor', {
      action: 'regenerate',
      token: '654321',
      password: 'my-pass',
    })
    expect(onTwoFactorRegenerated).toHaveBeenCalledWith({
      recoveryCodes: ['CC33-DD44', 'EE55-FF66'],
    })
    clickEl(getButton(document, 'Done'))
    // 2FA stays enabled after regenerating recovery codes.
    expect(document.querySelector('[data-mol-id="two-factor-disable"]')).toBeTruthy()

    await first.dispose()

    // Providing onTwoFactorRegenerate automatically shows Regenerate, and autoSubmitTwoFactorCode works on regenerate.
    const onTwoFactorRegenerate = vi.fn().mockResolvedValue({ recoveryCodes: ['GG77-HH88'] })
    render(AuthSection, {
      twoFactorEnabled: true,
      autoSubmitTwoFactorCode: true,
      requirePasswordForTwoFactorRegenerate: false,
      onTwoFactorRegenerate,
    })
    clickEl(document.querySelector<HTMLElement>('[data-mol-id="two-factor-regenerate"]')!)
    typeValue(getByLabel(document, 'Authentication code'), '778899')
    await waitFor(() =>
      expect(onTwoFactorRegenerate).toHaveBeenCalledExactlyOnceWith({ token: '778899' }),
    )
    await waitFor(() => expect(document.body.textContent).toContain('GG77-HH88'))
  })

  it('AccountSection and LogOutDeleteSection show inline validation errors via noValidate and forward dataMolId', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined)
    const onDelete = vi.fn().mockResolvedValue(undefined)

    render(AccountLogoutHost, {
      onClose: vi.fn(),
      account: {
        dataMolId: 'custom-account-section',
        fields: [{ name: 'backupEmail', label: 'Backup email', type: 'email', sensitive: true }],
        initialValues: { backupEmail: 'old@example.com' },
        onSave,
        reauthTwoFactor: true,
      },
      logoutDelete: {
        dataMolId: 'custom-logout-section',
        onDelete,
        requireTwoFactorOnDelete: true,
      },
    })

    expect(document.querySelector('[data-mol-id="custom-account-section"]')).toBeTruthy()
    expect(document.querySelector('[data-mol-id="custom-logout-section"]')).toBeTruthy()

    // AccountSection: invalid email renders inline error without browser popover blocking submit.
    const emailInput = getByLabel(document, 'Backup email')
    typeValue(emailInput, 'not-an-email')
    submitForm(emailInput.closest('form')!)
    await waitFor(() => expect(document.body.textContent).toContain('Enter a valid email address.'))

    // Valid sensitive change -> Confirm Identity modal validates missing password inline.
    typeValue(emailInput, 'new@example.com')
    submitForm(emailInput.closest('form')!)
    await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeTruthy())
    const reauthDialog = getDialog()
    submitForm(reauthDialog.querySelector('form')!)
    await waitFor(() => expect(reauthDialog.textContent).toContain('Enter your current password.'))
    typeValue(getByLabel(reauthDialog, 'Current password'), 'pw')
    submitForm(reauthDialog.querySelector('form')!)
    await waitFor(() =>
      expect(reauthDialog.textContent).toContain('Enter your authentication code.'),
    )
    expect(onSave).not.toHaveBeenCalled()
    clickEl(getButton(reauthDialog, 'Close'))

    // LogOutDeleteSection: validates missing password & 2FA code inline.
    clickEl(getButton(document, 'Delete account'))
    const deleteDialog = getDialog()
    submitForm(deleteDialog.querySelector('form')!)
    await waitFor(() => expect(deleteDialog.textContent).toContain('Enter your current password.'))
    typeValue(getByLabel(deleteDialog, 'Password'), 'pw')
    submitForm(deleteDialog.querySelector('form')!)
    await waitFor(() =>
      expect(deleteDialog.textContent).toContain('Enter your authentication code.'),
    )
    expect(onDelete).not.toHaveBeenCalled()
  })

  it('TiersUpgradeSection treats paid tiers missing stripePriceId as unavailable by default even with onSelectTier and allows unavailable: false opt-in', async () => {
    const onSelectTier = vi.fn().mockResolvedValue(undefined)

    // Summary layout: paid tier missing stripePriceId is unavailable even when onSelectTier is supplied.
    const first = render(TiersUpgradeSection, {
      layout: 'summary',
      tiers: [
        { planKey: 'free', name: 'Free', prices: [] },
        {
          planKey: 'pro',
          name: 'Pro',
          prices: [{ stripePriceId: null, interval: 'month', priceLabel: '$9/mo' }],
        },
      ],
      currentPlanKey: 'free',
      currentPlanName: 'Free',
      isFree: true,
      onSelectTier,
    })
    const summaryUnavail = document.querySelector<HTMLButtonElement>(
      '[data-mol-id="billing-unavailable"]',
    )
    expect(summaryUnavail?.disabled).toBe(true)
    expect(summaryUnavail?.textContent?.trim()).toBe('Unavailable')
    expect(queryButtons(document, 'Upgrade')).toHaveLength(0)
    await first.dispose()

    // Summary modal with mixed tiers: buyable tier is enabled and unconfigured tier renders disabled Unavailable.
    const second = render(TiersUpgradeSection, {
      layout: 'summary',
      tiers: [
        {
          planKey: 'pro',
          name: 'Pro',
          prices: [{ stripePriceId: 'price_pro', interval: 'month', priceLabel: '$9/mo' }],
        },
        {
          planKey: 'enterprise',
          name: 'Enterprise',
          prices: [{ stripePriceId: null, interval: 'year', priceLabel: '$99/yr' }],
        },
      ],
      currentPlanKey: 'free',
      currentPlanName: 'Free',
      isFree: true,
      onSelectTier,
    })
    clickEl(getButton(document, 'Upgrade'))
    const mixedDialog = getDialog()
    expect(getButton(mixedDialog, 'Subscribe').disabled).toBe(false)
    const modalUnavail = mixedDialog.querySelector<HTMLButtonElement>(
      '[data-mol-id="tier-modal-action-enterprise"]',
    )
    expect(modalUnavail?.disabled).toBe(true)
    expect(modalUnavail?.textContent?.trim()).toBe('Unavailable')
    await second.dispose()

    // Cards layout: null or empty stripePriceId renders disabled Unavailable, while unavailable: false opts in.
    const third = render(TiersUpgradeSection, {
      layout: 'cards',
      tiers: [
        {
          planKey: 'pro',
          name: 'Pro',
          prices: [{ stripePriceId: null, interval: 'month', priceLabel: '$9/mo' }],
        },
        {
          planKey: 'team',
          name: 'Team',
          prices: [{ stripePriceId: '', interval: 'month', priceLabel: '$19/mo' }],
        },
        {
          planKey: 'custom',
          name: 'Custom',
          prices: [{ interval: 'month', priceLabel: '$15/mo' }],
          unavailable: false,
        },
      ],
      currentPlanKey: 'free',
      currentPlanName: 'Free',
      isFree: true,
      onSelectTier,
    })
    const proBtn = document.querySelector<HTMLButtonElement>('[data-mol-id="tier-action-pro"]')
    const teamBtn = document.querySelector<HTMLButtonElement>('[data-mol-id="tier-action-team"]')
    const customBtn = document.querySelector<HTMLButtonElement>(
      '[data-mol-id="tier-action-custom"]',
    )
    expect(proBtn?.disabled).toBe(true)
    expect(proBtn?.textContent?.trim()).toBe('Unavailable')
    expect(teamBtn?.disabled).toBe(true)
    expect(teamBtn?.textContent?.trim()).toBe('Unavailable')
    expect(customBtn?.disabled).toBe(false)
    expect(customBtn?.textContent?.trim()).toBe('Subscribe')
    clickEl(customBtn!)
    await waitFor(() =>
      expect(onSelectTier).toHaveBeenCalledWith(
        expect.objectContaining({ planKey: 'custom' }),
        expect.objectContaining({ priceLabel: '$15/mo' }),
      ),
    )
    await third.dispose()

    // Summary layout: unavailable: false allows non-Stripe onSelectTier checkout through the modal.
    render(TiersUpgradeSection, {
      layout: 'summary',
      tiers: [
        {
          planKey: 'custom',
          name: 'Custom',
          prices: [{ interval: 'month', priceLabel: '$15/mo' }],
          unavailable: false,
        },
      ],
      currentPlanKey: 'free',
      currentPlanName: 'Free',
      isFree: true,
      onSelectTier,
    })
    clickEl(getButton(document, 'Upgrade'))
    const optInDialog = getDialog()
    clickEl(getButton(optInDialog, 'Subscribe'))
    await waitFor(() => expect(onSelectTier).toHaveBeenCalledTimes(2))
  })

  it('TiersUpgradeSection preserves Unavailable over generic actionLabel and supports per-state actionLabels', async () => {
    const onSelectTier = vi.fn().mockResolvedValue(undefined)
    const onCancel = vi.fn().mockResolvedValue(undefined)
    const tiers = [
      {
        planKey: 'free',
        name: 'Free',
        prices: [],
        actionLabel: 'Generic',
        actionLabels: { downgrade: 'Switch to Free' },
      },
      {
        planKey: 'monthly',
        name: 'Monthly',
        prices: [{ stripePriceId: 'price_mo', interval: 'month', priceLabel: '$5/mo' }],
        actionLabel: 'Generic',
        actionLabels: { renew: 'Renew Monthly' },
      },
      {
        planKey: 'yearly',
        name: 'Yearly',
        prices: [{ stripePriceId: 'price_yr', interval: 'year', priceLabel: '$50/yr' }],
        actionLabel: 'Generic',
        actionLabels: { subscribe: 'Upgrade Yearly' },
      },
      {
        planKey: 'pro_unconfigured',
        name: 'Pro Unconfigured',
        prices: [{ stripePriceId: null, interval: 'month', priceLabel: '$12/mo' }],
        actionLabel: 'Purchase Pro',
      },
      {
        planKey: 'enterprise',
        name: 'Enterprise',
        prices: [{ interval: 'year', priceLabel: '$99/yr' }],
        unavailable: true,
        actionLabel: 'Contact Sales',
        actionLabels: { unavailable: 'Coming Soon' },
      },
    ]

    const first = render(TiersUpgradeSection, {
      layout: 'cards',
      tiers,
      currentPlanKey: 'monthly',
      currentPlanName: 'Monthly',
      isFree: false,
      autoRenews: false,
      onSelectTier,
      onCancel,
    })

    const freeBtn = document.querySelector<HTMLButtonElement>('[data-mol-id="tier-action-free"]')
    const monthlyBtn = document.querySelector<HTMLButtonElement>(
      '[data-mol-id="tier-action-monthly"]',
    )
    const yearlyBtn = document.querySelector<HTMLButtonElement>(
      '[data-mol-id="tier-action-yearly"]',
    )
    const proBtn = document.querySelector<HTMLButtonElement>(
      '[data-mol-id="tier-action-pro_unconfigured"]',
    )
    const enterpriseBtn = document.querySelector<HTMLButtonElement>(
      '[data-mol-id="tier-action-enterprise"]',
    )

    expect(freeBtn?.textContent?.trim()).toBe('Switch to Free')
    expect(monthlyBtn?.textContent?.trim()).toBe('Renew Monthly')
    expect(yearlyBtn?.textContent?.trim()).toBe('Upgrade Yearly')
    expect(proBtn?.disabled).toBe(true)
    expect(proBtn?.textContent?.trim()).toBe('Unavailable')
    expect(enterpriseBtn?.disabled).toBe(true)
    expect(enterpriseBtn?.textContent?.trim()).toBe('Coming Soon')

    clickEl(freeBtn!)
    await waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1))
    clickEl(monthlyBtn!)
    await waitFor(() => expect(onSelectTier).toHaveBeenCalledTimes(1))
    clickEl(yearlyBtn!)
    await waitFor(() => expect(onSelectTier).toHaveBeenCalledTimes(2))
    await first.dispose()

    // Summary modal applies the exact same per-state actionLabels and never overwrites Unavailable with actionLabel.
    render(TiersUpgradeSection, {
      layout: 'summary',
      tiers,
      currentPlanKey: 'monthly',
      currentPlanName: 'Monthly',
      isFree: false,
      autoRenews: false,
      onSelectTier,
    })
    clickEl(getButton(document, 'Change plan'))
    const dialog = getDialog()
    expect(
      dialog.querySelector('[data-mol-id="tier-modal-action-monthly"]')?.textContent?.trim(),
    ).toBe('Renew Monthly')
    expect(
      dialog.querySelector('[data-mol-id="tier-modal-action-yearly"]')?.textContent?.trim(),
    ).toBe('Upgrade Yearly')
    const modalPro = dialog.querySelector<HTMLButtonElement>(
      '[data-mol-id="tier-modal-action-pro_unconfigured"]',
    )
    const modalEnt = dialog.querySelector<HTMLButtonElement>(
      '[data-mol-id="tier-modal-action-enterprise"]',
    )
    expect(modalPro?.disabled).toBe(true)
    expect(modalPro?.textContent?.trim()).toBe('Unavailable')
    expect(modalEnt?.disabled).toBe(true)
    expect(modalEnt?.textContent?.trim()).toBe('Coming Soon')
  })
})
