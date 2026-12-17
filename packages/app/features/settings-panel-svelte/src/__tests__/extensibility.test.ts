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
import CustomTiersCardList from './CustomTiersCardList.svelte'
import CustomTiersHost from './CustomTiersHost.svelte'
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

function render<Props extends Record<string, unknown>>(
  component: Component<Props>,
  props?: Props,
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
    const afterGate = Promise.withResolvers<void>()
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
    expect(document.querySelector('[data-mol-id="device-count"]')?.textContent?.trim()).toBe('2')
    expect(document.body.textContent).toContain('3d ago')
    expect(document.querySelector('h3')?.getAttribute('id')).toBe('devices-heading')
    expect(document.querySelector('section')?.getAttribute('aria-labelledby')).toBe(
      'devices-heading',
    )

    const renameButtons = queryButtons(document, 'Rename')
    clickEl(renameButtons[0])
    const dialog = getDialog()
    const nameInput = getByLabel(dialog, 'Device name')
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
    clickEl(getButton(document, 'Sign out'))
    clickEl(getButton(document, 'Sign out'))
    await waitFor(() => expect(document.querySelector('[role="alert"]')).toBeTruthy())

    clickEl(getButton(document, 'Sign out'))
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
})
