// @vitest-environment jsdom

import { createSignal, For, type JSX } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setIconSet } from '@molecule/app-icons'
import { iconSet } from '@molecule/app-icons-molecule'
import type * as AppPush from '@molecule/app-push'
import type * as AppSolid from '@molecule/app-solid'
import type * as AppSolidPush from '@molecule/app-solid/push'
import { setClassMap } from '@molecule/app-ui'
import { classMap } from '@molecule/app-ui-tailwind'

import {
  AccountSection,
  AuthSection,
  DevicesSection,
  LogOutDeleteSection,
  SettingsContainer,
  TiersUpgradeSection,
  useTiersUpgrade,
} from '../index.js'
import { NotificationsSection } from '../notifications.js'

const { http, logout, navigate, enablePush, disablePush, changePassword } = vi.hoisted(() => ({
  http: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
  logout: vi.fn(),
  navigate: vi.fn(),
  enablePush: vi.fn(),
  disablePush: vi.fn(),
  changePassword: vi.fn(),
}))

vi.mock('@molecule/app-solid', async (importOriginal) => ({
  ...(await importOriginal<typeof AppSolid>()),
  useAuth: () => ({
    user: () => ({ id: 'user-1', name: 'Ada', email: 'ada@example.test' }),
    logout,
  }),
  useAuthClient: () => ({}),
  useChangePassword: () => ({
    status: () => 'idle',
    error: () => null,
    changePassword,
    reset: vi.fn(),
  }),
  useHttpClient: () => http,
  useRouter: () => ({ navigate }),
  useProfileForm: () => ({
    formProps: {},
    formState: () => ({ values: { name: '', email: '' } }),
    isSubmitting: () => false,
    error: () => null,
    register: () => ({ name: '', value: '', onChange: () => {}, onBlur: () => {} }),
    getError: () => undefined,
    submit: () => Promise.resolve(),
  }),
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>, options?: { defaultValue?: string }) =>
      (options?.defaultValue ?? key).replace(/\{\{(\w+)\}\}/g, (_, k: string) =>
        values && k in values ? String(values[k]) : `{{${k}}}`,
      ),
  }),
}))

vi.mock('@molecule/app-solid/push', async (importOriginal) => ({
  ...(await importOriginal<typeof AppSolidPush>()),
  usePush: () => ({}),
}))

vi.mock('@molecule/app-push', async (importOriginal) => ({
  ...(await importOriginal<typeof AppPush>()),
  readCurrentDevicePushEnabled: async () => false,
  enablePushOnCurrentDevice: enablePush,
  disablePushOnCurrentDevice: disablePush,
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

function unmountAll(): void {
  for (const dispose of disposers.splice(0)) dispose()
}

function findButton(label: string, root: ParentNode = document): HTMLButtonElement {
  const btn = Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find(
    (el) => el.textContent?.trim() === label || el.getAttribute('aria-label') === label,
  )
  if (!btn) throw new Error(`Missing button "${label}"`)
  return btn
}

function queryButton(label: string, root: ParentNode = document): HTMLButtonElement | null {
  return (
    Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find(
      (el) => el.textContent?.trim() === label || el.getAttribute('aria-label') === label,
    ) ?? null
  )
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

function queryInputByLabel(label: string, root: ParentNode = document): HTMLInputElement | null {
  const lbl = Array.from(root.querySelectorAll<HTMLLabelElement>('label')).find(
    (el) => el.textContent?.trim() === label,
  )
  if (!lbl) return null
  const forId = lbl.getAttribute('for')
  return forId
    ? root.querySelector<HTMLInputElement>(`#${CSS.escape(forId)}`)
    : lbl.querySelector<HTMLInputElement>('input')
}

function typeValue(input: HTMLInputElement, value: string): void {
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function submitForm(input: HTMLInputElement): void {
  const form = input.closest('form')
  if (!form) throw new Error('Missing enclosing form')
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
}

function getDialog(): HTMLElement {
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')
  if (!dialog) throw new Error('Missing dialog')
  return dialog
}

beforeEach(() => {
  setIconSet(iconSet)
  setClassMap(classMap)
  http.get.mockResolvedValue({ data: {} })
})

afterEach(() => {
  unmountAll()
  vi.resetAllMocks()
})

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

describe('settings panel extensibility', () => {
  it('LogOutDeleteSection awaits onAfterLogout, supports custom onLogout and redirectTo', async () => {
    const afterGate = deferred<void>()
    const onLogout = vi.fn().mockResolvedValue(undefined)
    const onAfterLogout = vi.fn().mockReturnValue(afterGate.promise)
    const onClose = vi.fn()

    mount(() => (
      <SettingsContainer onClose={onClose}>
        <LogOutDeleteSection
          onLogout={onLogout}
          onAfterLogout={onAfterLogout}
          redirectTo="/"
          showDelete={false}
        />
      </SettingsContainer>
    ))

    expect(queryButton('Delete account')).toBeNull()
    findButton('Sign out').click()

    await vi.waitFor(() => expect(onAfterLogout).toHaveBeenCalledTimes(1))
    expect(onLogout).toHaveBeenCalledTimes(1)
    expect(logout).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(navigate).not.toHaveBeenCalled()

    afterGate.resolve()
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(navigate).toHaveBeenCalledWith('/')
  })

  it('LogOutDeleteSection enforces typed confirmation, deletePasswordField, and custom onDelete', async () => {
    const onDelete = vi.fn().mockResolvedValue(undefined)
    const onAfterDelete = vi.fn().mockResolvedValue(undefined)
    const onClose = vi.fn()

    mount(() => (
      <SettingsContainer onClose={onClose}>
        <LogOutDeleteSection
          confirmText="alice"
          confirmNormalizer={(v) => v.trim().toLowerCase()}
          deletePasswordField="currentPassword"
          requireTwoFactorOnDelete
          redirectTo="/"
        />
      </SettingsContainer>
    ))

    findButton('Delete account').click()
    const dialog = getDialog()
    const confirmInput = findInputByLabel('Type alice to confirm', dialog)
    const passwordInput = findInputByLabel('Password', dialog)
    const codeInput = findInputByLabel('Authentication code', dialog)

    typeValue(confirmInput, 'bob')
    typeValue(passwordInput, 'secret-pw')
    typeValue(codeInput, '123456')
    submitForm(passwordInput)

    await vi.waitFor(() => expect(dialog.querySelector('[role="alert"]')).toBeTruthy())
    expect(http.delete).not.toHaveBeenCalled()

    typeValue(confirmInput, '  ALICE ')
    submitForm(passwordInput)

    await vi.waitFor(() =>
      expect(http.delete).toHaveBeenCalledExactlyOnceWith('/api/users/user-1', {
        data: { currentPassword: 'secret-pw', twoFactorCode: '123456' },
      }),
    )
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith('/'))

    unmountAll()
    vi.clearAllMocks()

    mount(() => (
      <SettingsContainer onClose={onClose}>
        <LogOutDeleteSection
          confirmText="alice"
          onDelete={onDelete}
          onAfterDelete={onAfterDelete}
          redirectTo="/"
        />
      </SettingsContainer>
    ))
    findButton('Delete account').click()
    const d2 = getDialog()
    typeValue(findInputByLabel('Type alice to confirm', d2), 'alice')
    const pw2 = findInputByLabel('Password', d2)
    typeValue(pw2, 'pw-2')
    submitForm(pw2)

    await vi.waitFor(() =>
      expect(onDelete).toHaveBeenCalledExactlyOnceWith({
        userId: 'user-1',
        password: 'pw-2',
        confirmation: 'alice',
      }),
    )
    expect(http.delete).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(onAfterDelete).toHaveBeenCalledTimes(1))
  })

  it('AuthSection blocks closing recovery codes until acknowledged and supports password-gated setup + 2FA password change', async () => {
    const onChangePassword = vi.fn().mockResolvedValue(undefined)
    http.post
      .mockResolvedValueOnce({ data: { secret: 'SECRET-KEY' } })
      .mockResolvedValueOnce({ data: { recoveryCodes: ['REC-1', 'REC-2'] } })

    mount(() => (
      <AuthSection
        requirePasswordForTwoFactorSetup
        requireRecoveryAck
        requireTwoFactorOnPasswordChange="when-enabled"
        onChangePassword={onChangePassword}
      />
    ))

    findButton('Enable').click()
    const setupDialog = getDialog()
    const setupPw = findInputByLabel('Current password', setupDialog)
    typeValue(setupPw, 'my-pass')
    submitForm(setupPw)

    await vi.waitFor(() =>
      expect(http.post).toHaveBeenCalledWith('/api/users/user-1/verify-two-factor', {
        action: 'setup',
        password: 'my-pass',
      }),
    )

    await vi.waitFor(() => expect(setupDialog.querySelector('#tf-token')).toBeTruthy())
    const tokenInput = findInputByLabel('Authentication code', setupDialog)
    typeValue(tokenInput, '123456')
    submitForm(tokenInput)

    await vi.waitFor(() => expect(setupDialog.textContent).toContain('REC-1'))
    // Cannot close via Done or modal Close button before acknowledging.
    findButton('Done', setupDialog).click()
    expect(setupDialog.querySelector('[role="alert"]')).toBeTruthy()
    expect(setupDialog.textContent).toContain('REC-1')

    findButton('Close', setupDialog).click()
    expect(setupDialog.textContent).toContain('REC-1')

    // Check acknowledgment checkbox -> now Done closes cleanly.
    const ackCheckbox = setupDialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    ackCheckbox.click()
    findButton('Done', setupDialog).click()
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull())

    // Now 2FA is enabled, so Change Password requires a 2FA code.
    findButton('Change password').click()
    const pwDialog = getDialog()
    typeValue(findInputByLabel('Current Password', pwDialog), 'old-pw')
    const newPw = findInputByLabel('New Password', pwDialog)
    typeValue(newPw, 'new-pw-1234')
    typeValue(findInputByLabel('Authentication code', pwDialog), '654321')
    submitForm(newPw)

    await vi.waitFor(() =>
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

    mount(() => (
      <AuthSection twoFactorEnabled={true} requireTwoFactorOnPasswordChange="when-enabled" />
    ))

    findButton('Change password').click()
    const pwDialog = getDialog()
    typeValue(findInputByLabel('Current Password', pwDialog), 'old-pw')
    const newPw = findInputByLabel('New Password', pwDialog)
    typeValue(newPw, 'new-pw-1234')
    typeValue(findInputByLabel('Authentication code', pwDialog), '654321')
    submitForm(newPw)

    await vi.waitFor(() =>
      expect(http.patch).toHaveBeenCalledExactlyOnceWith('/api/users/user-1/password', {
        currentPassword: 'old-pw',
        newPassword: 'new-pw-1234',
        twoFactorCode: '654321',
      }),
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

    mount(() => (
      <AccountSection
        fields={fields}
        initialValues={{
          firstName: 'Ada',
          lastName: 'Lovelace',
          backupEmail: 'old@example.test',
        }}
        onSave={onSave}
        reauthTwoFactor
      >
        <div data-testid="phone-row">Phone verification</div>
      </AccountSection>
    ))

    expect(document.querySelector('[data-testid="phone-row"]')).toBeTruthy()
    const firstInput = findInputByLabel('First name')
    typeValue(firstInput, 'Augusta')
    findButton('Save').click()

    // Non-sensitive edit saves immediately without re-auth modal.
    await vi.waitFor(() =>
      expect(onSave).toHaveBeenCalledExactlyOnceWith({
        firstName: 'Augusta',
        lastName: 'Lovelace',
        backupEmail: 'old@example.test',
      }),
    )

    // Sensitive edit opens built-in Confirm Identity modal with password + 2FA.
    typeValue(findInputByLabel('Backup email'), 'new@example.test')
    findButton('Save').click()

    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeTruthy())
    const reauthDialog = getDialog()
    const reauthPw = findInputByLabel('Current password', reauthDialog)
    typeValue(reauthPw, 'pw-reauth')
    typeValue(findInputByLabel('Authentication code', reauthDialog), '112233')
    submitForm(reauthPw)

    await vi.waitFor(() =>
      expect(onSave).toHaveBeenNthCalledWith(2, {
        firstName: 'Augusta',
        lastName: 'Lovelace',
        backupEmail: 'new@example.test',
        currentPassword: 'pw-reauth',
        twoFactorCode: '112233',
      }),
    )
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull())

    // Custom onReauth hook can cancel (null) or supply custom credentials.
    unmountAll()
    onSave.mockClear()
    const onReauth = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ reauthToken: 'tok-99' })

    mount(() => (
      <AccountSection
        fields={fields}
        initialValues={{
          firstName: 'Ada',
          lastName: 'Lovelace',
          backupEmail: 'old@example.test',
        }}
        onSave={onSave}
        onReauth={onReauth}
      />
    ))

    typeValue(findInputByLabel('Backup email'), 'updated@example.test')
    findButton('Save').click()
    await vi.waitFor(() => expect(onReauth).toHaveBeenCalledTimes(1))
    expect(onSave).not.toHaveBeenCalled()

    findButton('Save').click()
    await vi.waitFor(() =>
      expect(onSave).toHaveBeenCalledExactlyOnceWith({
        firstName: 'Ada',
        lastName: 'Lovelace',
        backupEmail: 'updated@example.test',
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

    mount(() => (
      <NotificationsSection
        loadEnabled={loadEnabled}
        onEnable={onEnable}
        onDisable={onDisable}
        onToggle={onToggle}
      />
    ))

    const toggle = document.querySelector<HTMLButtonElement>('[role="switch"]')!
    toggle.click()
    await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).toBeTruthy())
    expect(enablePush).not.toHaveBeenCalled()
    expect(onToggle).not.toHaveBeenCalled()

    toggle.click()
    await vi.waitFor(() => expect(onToggle).toHaveBeenNthCalledWith(1, true))
    expect(toggle.getAttribute('aria-checked')).toBe('true')

    toggle.click()
    await vi.waitFor(() => expect(onToggle).toHaveBeenNthCalledWith(2, false))
    expect(onDisable).toHaveBeenCalledTimes(1)
    expect(disablePush).not.toHaveBeenCalled()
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

    mount(() => (
      <DevicesSection
        allowRename
        onRename={onRename}
        onRevoke={onRevoke}
        keepRevokedVisible
        showCount
        showLastSeen
        headingId="devices-heading"
      />
    ))

    await vi.waitFor(() => expect(document.body.textContent).toContain('Laptop'))
    expect(document.querySelector('[data-mol-id="device-count"]')?.textContent).toBe('2 devices')
    expect(document.body.textContent).toContain('3d ago')
    expect(document.querySelector('h3')?.getAttribute('id')).toBe('devices-heading')
    expect(document.querySelector('section')?.getAttribute('aria-labelledby')).toBe(
      'devices-heading',
    )
    expect(document.querySelector('[data-mol-id="device"][data-device-id="d1"]')).toBeTruthy()
    expect(document.querySelector('[data-mol-id="device"][data-device-id="d2"]')).toBeTruthy()

    findButton('Rename Phone').click()
    const dialog = getDialog()
    const nameInput = findInputByLabel('Device name', dialog)
    typeValue(nameInput, '   ')
    submitForm(nameInput)
    await vi.waitFor(() => expect(dialog.textContent).toContain('Device name is required.'))
    expect(onRename).not.toHaveBeenCalled()

    typeValue(nameInput, 'Work Phone')
    submitForm(nameInput)

    await vi.waitFor(() =>
      expect(onRename).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: 'd1' }),
        'Work Phone',
      ),
    )
    await vi.waitFor(() => expect(document.body.textContent).toContain('Work Phone'))

    // Revoke Laptop -> stays listed as "Device Revoked".
    findButton('Revoke Laptop').click()
    findButton('Confirm revoke Laptop').click()
    await vi.waitFor(() =>
      expect(onRevoke).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'd2' })),
    )
    await vi.waitFor(() => expect(document.body.textContent).toContain('Device Revoked'))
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

    mount(() => (
      <TiersUpgradeSection
        layout="cards"
        tiers={tiers}
        currentPlanKey="pro"
        currentPlanName="Pro"
        isFree={false}
        autoRenews={false}
        onSelectTier={onSelectTier}
        onCancel={onCancel}
      />
    ))

    expect(document.body.textContent).toContain('Current')
    expect(document.body.textContent).toContain('Unlimited sends')
    expect(document.body.textContent).toContain('Expires Dec 31')

    findButton('Downgrade').click()
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1))

    findButton('Renew').click()
    await vi.waitFor(() =>
      expect(onSelectTier).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ planKey: 'pro' }),
        expect.objectContaining({ stripePriceId: 'price_pro' }),
      ),
    )

    expect(findButton('Unavailable').hasAttribute('disabled')).toBe(true)

    // Custom composable layout reading useTiersUpgrade() from children (zero render* props).
    function CustomCardList(): JSX.Element {
      const ctx = useTiersUpgrade()
      return (
        <div>
          <span data-testid="ctx-plan">{ctx.planKey}</span>
          <For each={ctx.tiers}>
            {(tier) => (
              <button
                type="button"
                onClick={() =>
                  void ctx.startCheckout(tier.prices[0]?.stripePriceId ?? '', tier, tier.prices[0])
                }
              >
                Custom {tier.name}
              </button>
            )}
          </For>
        </div>
      )
    }

    unmountAll()
    mount(() => (
      <TiersUpgradeSection
        layout="custom"
        tiers={tiers}
        currentPlanKey="pro"
        onSelectTier={onSelectTier}
      >
        <CustomCardList />
      </TiersUpgradeSection>
    ))

    expect(document.querySelector('[data-testid="ctx-plan"]')?.textContent).toBe('pro')
    findButton('Custom Pro').click()
    await vi.waitFor(() => expect(onSelectTier).toHaveBeenCalledTimes(2))
  })

  it('AuthSection renders local QR SVG + otpauth link from keyUrl, splits enable/disable password flags, enforces minPasswordLength, and auto-submits 6-digit codes', async () => {
    const onTwoFactorSetup = vi.fn().mockResolvedValue({
      keyUrl: 'otpauth://totp/App:user@example.com?secret=JBSWY3DPEHPK3PXP&issuer=App',
      secret: 'JBSWY3DPEHPK3PXP',
    })
    const onTwoFactorEnable = vi.fn().mockResolvedValue({})
    const onTwoFactorDisable = vi.fn().mockResolvedValue(undefined)
    const onChangePassword = vi.fn().mockResolvedValue(undefined)
    const [twoFactorEnabled, setTwoFactorEnabled] = createSignal(false)

    mount(() => (
      <AuthSection
        dataMolId="custom-auth-section"
        twoFactorEnabled={twoFactorEnabled()}
        requirePasswordForTwoFactorSetup
        requirePasswordForTwoFactorEnable={false}
        requirePasswordForTwoFactorDisable
        autoSubmitTwoFactorCode
        minPasswordLength={8}
        onChangePassword={onChangePassword}
        onTwoFactorSetup={onTwoFactorSetup}
        onTwoFactorEnable={onTwoFactorEnable}
        onTwoFactorDisable={onTwoFactorDisable}
      />
    ))

    expect(document.querySelector('[data-mol-id="custom-auth-section"]')).toBeTruthy()

    // Inline noValidate validation + minPasswordLength in Change Password modal.
    findButton('Change password').click()
    let dialog = getDialog()
    dialog
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await vi.waitFor(() => expect(dialog.textContent).toContain('Enter your current password.'))
    typeValue(findInputByLabel('Current Password', dialog), 'old-pass')
    typeValue(findInputByLabel('New Password', dialog), 'short')
    dialog
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await vi.waitFor(() =>
      expect(dialog.textContent).toContain('Password must be at least 8 characters.'),
    )
    expect(onChangePassword).not.toHaveBeenCalled()
    findButton('Close', dialog).click()

    // Enable 2FA: password asked on setup, NOT repeated on enable verify step; QR rendered locally from keyUrl with otpauth:// link; 6-digit code auto-submits.
    findButton('Enable').click()
    dialog = getDialog()
    dialog
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await vi.waitFor(() => expect(dialog.textContent).toContain('Enter your current password.'))

    typeValue(findInputByLabel('Current password', dialog), 'pw-once')
    dialog
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await vi.waitFor(() =>
      expect(onTwoFactorSetup).toHaveBeenCalledExactlyOnceWith({ password: 'pw-once' }),
    )

    await vi.waitFor(() =>
      expect(dialog.querySelector('a[aria-label="Open in authenticator app"]')).toBeTruthy(),
    )
    const qrLink = dialog.querySelector<HTMLAnchorElement>(
      'a[aria-label="Open in authenticator app"]',
    )!
    expect(qrLink.getAttribute('data-mol-id')).toBe('two-factor-qr-link')
    expect(qrLink.getAttribute('href')).toBe(
      'otpauth://totp/App:user@example.com?secret=JBSWY3DPEHPK3PXP&issuer=App',
    )
    const qrImg = qrLink.querySelector('img')
    expect(qrImg?.getAttribute('src')).toMatch(/^data:image\/svg\+xml;charset=utf-8,/)
    // Password field is NOT shown again because requirePasswordForTwoFactorEnable is false.
    expect(queryInputByLabel('Current password', dialog)).toBeNull()

    // Auto-submit on 6-digit code.
    typeValue(findInputByLabel('Authentication code', dialog), '654321')
    await vi.waitFor(() =>
      expect(onTwoFactorEnable).toHaveBeenCalledExactlyOnceWith({ token: '654321' }),
    )

    // Disable 2FA: STILL requires password because requirePasswordForTwoFactorDisable is true.
    setTwoFactorEnabled(true)
    findButton('Disable').click()
    dialog = getDialog()
    expect(findInputByLabel('Current password', dialog)).toBeTruthy()
    typeValue(findInputByLabel('Authentication code', dialog), '123456')
    dialog
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await vi.waitFor(() => expect(dialog.textContent).toContain('Enter your current password.'))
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

    mount(() => (
      <TiersUpgradeSection
        dataMolId="custom-billing-section"
        layout="cards"
        tiers={tiers}
        currentPlanKey="monthly"
        currentPlanName="Monthly"
        isFree={false}
        autoRenews={false}
        onSelectTier={onSelectTier}
        onCancel={onCancel}
      />
    ))

    expect(document.querySelector('[data-mol-id="custom-billing-section"]')).toBeTruthy()
    expect(document.querySelector('[data-mol-id="tier-price-monthly"]')?.textContent).toBe('$5/mo')
    expect(document.querySelector('[data-mol-id="tier-status-monthly"]')?.textContent).toBe(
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
    expect(monthlyBtn?.textContent).toBe('Unavailable')

    // Purchase shows transient doneLabel ("Purchased!").
    findButton('Purchase').click()
    await vi.waitFor(() => expect(onSelectTier).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(findButton('Purchased!')).toBeTruthy())

    // Downgrade shows transient doneLabel ("Downgraded!").
    findButton('Downgrade').click()
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(findButton('Downgraded!')).toBeTruthy())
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

    mount(() => (
      <TiersUpgradeSection
        layout="summary"
        tiers={tiers}
        currentPlanKey="monthly"
        currentPlanName="Monthly"
        isFree={false}
        autoRenews={false}
        onSelectTier={onSelectTier}
      />
    ))

    // Summary row shows current tier statusNote AND Change plan, hiding Cancel because autoRenews is false.
    expect(document.querySelector('[data-mol-id="tier-status-monthly"]')?.textContent).toBe(
      'Expires Jan 1',
    )
    expect(queryButton('Cancel')).toBeNull()
    findButton('Change plan').click()

    const dialog = getDialog()
    expect(dialog.textContent).toContain('Save 20% billed annually')
    expect(dialog.querySelector('[aria-label="Not included: Priority support"]')).toBeTruthy()
    expect(findButton('Renew', dialog)).toBeTruthy()
    expect(findButton('Switch to Yearly', dialog)).toBeTruthy()

    findButton('Switch to Yearly', dialog).click()
    await vi.waitFor(() =>
      expect(onSelectTier).toHaveBeenCalledWith(
        expect.objectContaining({ planKey: 'yearly' }),
        expect.objectContaining({ stripePriceId: 'price_yr' }),
      ),
    )

    // Custom layout can open the modal via useTiersUpgrade().openUpgradeModal().
    function CustomOpener(): JSX.Element {
      const { openUpgradeModal } = useTiersUpgrade()
      return (
        <button type="button" onClick={openUpgradeModal}>
          Open plans
        </button>
      )
    }
    unmountAll()
    mount(() => (
      <TiersUpgradeSection
        layout="custom"
        tiers={tiers}
        currentPlanKey="free"
        currentPlanName="Free"
        isFree
        onSelectTier={onSelectTier}
      >
        <CustomOpener />
      </TiersUpgradeSection>
    ))
    findButton('Open plans').click()
    const customDialog = getDialog()
    expect(findButton('Switch to Yearly', customDialog)).toBeTruthy()

    // Dev setup with only unavailable paid tiers shows disabled Unavailable button in summary.
    unmountAll()
    mount(() => (
      <TiersUpgradeSection
        layout="summary"
        tiers={[
          {
            planKey: 'pro',
            name: 'Pro',
            prices: [{ interval: 'month', priceLabel: '$9' }],
            unavailable: true,
          },
        ]}
        currentPlanKey="free"
        currentPlanName="Free"
        isFree
      />
    ))
    const unavail = document.querySelector<HTMLButtonElement>('[data-mol-id="billing-unavailable"]')
    expect(unavail?.disabled).toBe(true)

    // Non-auto-renewing paid summary with unavailable paid tier shows disabled Unavailable button and hides Cancel.
    unmountAll()
    mount(() => (
      <TiersUpgradeSection
        layout="summary"
        tiers={[
          {
            planKey: 'pro',
            name: 'Pro',
            prices: [{ interval: 'month', priceLabel: '$9' }],
            unavailable: true,
          },
        ]}
        currentPlanKey="pro"
        currentPlanName="Pro"
        isFree={false}
        autoRenews={false}
      />
    ))
    const paidUnavail = document.querySelector<HTMLButtonElement>(
      '[data-mol-id="billing-unavailable"]',
    )
    expect(paidUnavail?.disabled).toBe(true)
    expect(paidUnavail?.textContent).toBe('Unavailable')
    expect(queryButton('Cancel')).toBeNull()

    // Auto-renewing paid summary shows BOTH Change plan and Cancel.
    unmountAll()
    mount(() => (
      <TiersUpgradeSection
        layout="summary"
        tiers={tiers}
        currentPlanKey="monthly"
        currentPlanName="Monthly"
        isFree={false}
        autoRenews
        onSelectTier={onSelectTier}
      />
    ))
    expect(findButton('Change plan')).toBeTruthy()
    expect(findButton('Cancel')).toBeTruthy()
  })

  it('AuthSection defaults password re-auth on setup/disable, always shows recovery Copy/Download, and supports regenerate', async () => {
    const onTwoFactorRegenerated = vi.fn()
    http.post
      .mockResolvedValueOnce({ data: { secret: 'DEF-SEC' } })
      .mockResolvedValueOnce({ data: { twoFactorEnabled: true, recoveryCodes: ['AA11-BB22'] } })
      .mockResolvedValueOnce({ data: { recoveryCodes: ['CC33-DD44', 'EE55-FF66'] } })

    mount(() => (
      <AuthSection allowRegenerateRecoveryCodes onTwoFactorRegenerated={onTwoFactorRegenerated} />
    ))

    // Default Enable prompts for current password before setup, then code (no second password).
    findButton('Enable').click()
    const setupPw = document.querySelector<HTMLInputElement>('#tf-setup-password')!
    expect(setupPw).toBeTruthy()
    typeValue(setupPw, 'my-pass')
    submitForm(setupPw)

    await vi.waitFor(() => expect(document.querySelector('#tf-token')).toBeTruthy())
    expect(document.querySelector('#tf-password')).toBeNull()
    const tokenInput = findInputByLabel('Authentication code', getDialog())
    typeValue(tokenInput, '123456')
    submitForm(tokenInput)

    // Recovery codes modal always renders Copy & Download even without requireRecoveryAck.
    await vi.waitFor(() => expect(getDialog().textContent).toContain('AA11-BB22'))
    expect(document.querySelector('[data-mol-id="two-factor-recovery-copy"]')).toBeTruthy()
    expect(document.querySelector('[data-mol-id="two-factor-recovery-download"]')).toBeTruthy()
    findButton('Done', getDialog()).click()
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull())

    // Regenerate recovery codes requires code + current password by default and shows fresh codes.
    document.querySelector<HTMLElement>('[data-mol-id="two-factor-regenerate"]')!.click()
    const regenDialog = getDialog()
    expect(regenDialog.textContent).toContain('Regenerate recovery codes')
    typeValue(findInputByLabel('Authentication code', regenDialog), '654321')
    const regenPw = regenDialog.querySelector<HTMLInputElement>('#tf-password')!
    expect(regenPw).toBeTruthy()
    typeValue(regenPw, 'my-pass')
    submitForm(regenPw)

    await vi.waitFor(() => expect(getDialog().textContent).toContain('CC33-DD44'))
    expect(http.post).toHaveBeenNthCalledWith(3, '/api/users/user-1/verify-two-factor', {
      action: 'regenerate',
      token: '654321',
      password: 'my-pass',
    })
    expect(onTwoFactorRegenerated).toHaveBeenCalledWith({
      recoveryCodes: ['CC33-DD44', 'EE55-FF66'],
    })
    findButton('Done', getDialog()).click()
    // 2FA remains enabled after regeneration.
    expect(document.querySelector('[data-mol-id="two-factor-regenerate"]')).toBeTruthy()
    expect(document.querySelector('[data-mol-id="two-factor-disable"]')).toBeTruthy()

    // Providing onTwoFactorRegenerate enables Regenerate button by default and supports autoSubmitTwoFactorCode.
    unmountAll()
    const onTwoFactorRegenerate = vi.fn().mockResolvedValue({ recoveryCodes: ['GG77-HH88'] })
    const onRegeneratedCustom = vi.fn()
    mount(() => (
      <AuthSection
        twoFactorEnabled
        requirePasswordForTwoFactorRegenerate={false}
        autoSubmitTwoFactorCode
        onTwoFactorRegenerate={onTwoFactorRegenerate}
        onTwoFactorRegenerated={onRegeneratedCustom}
      />
    ))
    document.querySelector<HTMLElement>('[data-mol-id="two-factor-regenerate"]')!.click()
    const autoDialog = getDialog()
    expect(autoDialog.querySelector('#tf-password')).toBeNull()
    typeValue(findInputByLabel('Authentication code', autoDialog), '112233')
    await vi.waitFor(() =>
      expect(onTwoFactorRegenerate).toHaveBeenCalledExactlyOnceWith({ token: '112233' }),
    )
    await vi.waitFor(() => expect(getDialog().textContent).toContain('GG77-HH88'))
    expect(onRegeneratedCustom).toHaveBeenCalledWith({ recoveryCodes: ['GG77-HH88'] })
  })

  it('AccountSection and LogOutDeleteSection show inline validation errors via noValidate and forward dataMolId', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined)
    const onDelete = vi.fn().mockResolvedValue(undefined)

    mount(() => (
      <SettingsContainer onClose={vi.fn()}>
        <AccountSection
          dataMolId="custom-account-section"
          fields={[{ name: 'backupEmail', label: 'Backup email', type: 'email', sensitive: true }]}
          initialValues={{ backupEmail: 'old@example.com' }}
          onSave={onSave}
          reauthTwoFactor
        />
        <LogOutDeleteSection
          dataMolId="custom-logout-section"
          onDelete={onDelete}
          requireTwoFactorOnDelete
        />
      </SettingsContainer>
    ))

    expect(document.querySelector('[data-mol-id="custom-account-section"]')).toBeTruthy()
    expect(document.querySelector('[data-mol-id="custom-logout-section"]')).toBeTruthy()

    // AccountSection: invalid email renders inline error without browser popover blocking submit.
    const emailInput = findInputByLabel('Backup email')
    typeValue(emailInput, 'not-an-email')
    submitForm(emailInput)
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain('Enter a valid email address.'),
    )

    // Valid sensitive change -> Confirm Identity modal validates missing password inline.
    typeValue(emailInput, 'new@example.com')
    submitForm(emailInput)
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeTruthy())
    const reauthDialog = getDialog()
    reauthDialog
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await vi.waitFor(() =>
      expect(reauthDialog.textContent).toContain('Enter your current password.'),
    )
    typeValue(findInputByLabel('Current password', reauthDialog), 'pw')
    reauthDialog
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await vi.waitFor(() =>
      expect(reauthDialog.textContent).toContain('Enter your authentication code.'),
    )
    expect(onSave).not.toHaveBeenCalled()
    findButton('Close', reauthDialog).click()

    // LogOutDeleteSection: validates missing password & 2FA code inline.
    findButton('Delete account').click()
    const deleteDialog = getDialog()
    deleteDialog
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await vi.waitFor(() =>
      expect(deleteDialog.textContent).toContain('Enter your current password.'),
    )
    typeValue(findInputByLabel('Password', deleteDialog), 'pw')
    deleteDialog
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await vi.waitFor(() =>
      expect(deleteDialog.textContent).toContain('Enter your authentication code.'),
    )
    expect(onDelete).not.toHaveBeenCalled()
  })

  it('TiersUpgradeSection treats paid tiers missing stripePriceId as unavailable by default even with onSelectTier and allows unavailable: false opt-in', async () => {
    const onSelectTier = vi.fn().mockResolvedValue(undefined)

    // Summary layout: paid tier missing stripePriceId is unavailable even when onSelectTier is supplied.
    mount(() => (
      <TiersUpgradeSection
        layout="summary"
        tiers={[
          { planKey: 'free', name: 'Free', prices: [] },
          {
            planKey: 'pro',
            name: 'Pro',
            prices: [{ stripePriceId: null, interval: 'month', priceLabel: '$9/mo' }],
          },
        ]}
        currentPlanKey="free"
        currentPlanName="Free"
        isFree
        onSelectTier={onSelectTier}
      />
    ))
    const summaryUnavail = document.querySelector<HTMLButtonElement>(
      '[data-mol-id="billing-unavailable"]',
    )
    expect(summaryUnavail?.disabled).toBe(true)
    expect(summaryUnavail?.textContent).toBe('Unavailable')
    expect(queryButton('Upgrade')).toBeNull()

    // Summary modal with mixed tiers: buyable tier is enabled and unconfigured tier renders disabled Unavailable.
    unmountAll()
    mount(() => (
      <TiersUpgradeSection
        layout="summary"
        tiers={[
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
        ]}
        currentPlanKey="free"
        currentPlanName="Free"
        isFree
        onSelectTier={onSelectTier}
      />
    ))
    findButton('Upgrade').click()
    const mixedDialog = getDialog()
    expect(findButton('Subscribe', mixedDialog).disabled).toBe(false)
    const modalUnavail = mixedDialog.querySelector<HTMLButtonElement>(
      '[data-mol-id="tier-modal-action-enterprise"]',
    )
    expect(modalUnavail?.disabled).toBe(true)
    expect(modalUnavail?.textContent).toBe('Unavailable')

    // Cards layout: null or empty stripePriceId renders disabled Unavailable, while unavailable: false opts in.
    unmountAll()
    mount(() => (
      <TiersUpgradeSection
        layout="cards"
        tiers={[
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
        ]}
        currentPlanKey="free"
        currentPlanName="Free"
        isFree
        onSelectTier={onSelectTier}
      />
    ))
    const proBtn = document.querySelector<HTMLButtonElement>('[data-mol-id="tier-action-pro"]')
    const teamBtn = document.querySelector<HTMLButtonElement>('[data-mol-id="tier-action-team"]')
    const customBtn = document.querySelector<HTMLButtonElement>(
      '[data-mol-id="tier-action-custom"]',
    )
    expect(proBtn?.disabled).toBe(true)
    expect(proBtn?.textContent).toBe('Unavailable')
    expect(teamBtn?.disabled).toBe(true)
    expect(teamBtn?.textContent).toBe('Unavailable')
    expect(customBtn?.disabled).toBe(false)
    expect(customBtn?.textContent).toBe('Subscribe')
    customBtn?.click()
    await vi.waitFor(() =>
      expect(onSelectTier).toHaveBeenCalledWith(
        expect.objectContaining({ planKey: 'custom' }),
        expect.objectContaining({ priceLabel: '$15/mo' }),
      ),
    )

    // Summary layout: unavailable: false allows non-Stripe onSelectTier checkout through the modal.
    unmountAll()
    mount(() => (
      <TiersUpgradeSection
        layout="summary"
        tiers={[
          {
            planKey: 'custom',
            name: 'Custom',
            prices: [{ interval: 'month', priceLabel: '$15/mo' }],
            unavailable: false,
          },
        ]}
        currentPlanKey="free"
        currentPlanName="Free"
        isFree
        onSelectTier={onSelectTier}
      />
    ))
    findButton('Upgrade').click()
    const optInDialog = getDialog()
    findButton('Subscribe', optInDialog).click()
    await vi.waitFor(() => expect(onSelectTier).toHaveBeenCalledTimes(2))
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

    mount(() => (
      <TiersUpgradeSection
        layout="cards"
        tiers={tiers}
        currentPlanKey="monthly"
        currentPlanName="Monthly"
        isFree={false}
        autoRenews={false}
        onSelectTier={onSelectTier}
        onCancel={onCancel}
      />
    ))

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

    expect(freeBtn?.textContent).toBe('Switch to Free')
    expect(monthlyBtn?.textContent).toBe('Renew Monthly')
    expect(yearlyBtn?.textContent).toBe('Upgrade Yearly')
    expect(proBtn?.disabled).toBe(true)
    expect(proBtn?.textContent).toBe('Unavailable')
    expect(enterpriseBtn?.disabled).toBe(true)
    expect(enterpriseBtn?.textContent).toBe('Coming Soon')

    freeBtn?.click()
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1))
    monthlyBtn?.click()
    await vi.waitFor(() => expect(onSelectTier).toHaveBeenCalledTimes(1))
    yearlyBtn?.click()
    await vi.waitFor(() => expect(onSelectTier).toHaveBeenCalledTimes(2))

    // Summary modal applies the exact same per-state actionLabels and never overwrites Unavailable with actionLabel.
    unmountAll()
    mount(() => (
      <TiersUpgradeSection
        layout="summary"
        tiers={tiers}
        currentPlanKey="monthly"
        currentPlanName="Monthly"
        isFree={false}
        autoRenews={false}
        onSelectTier={onSelectTier}
      />
    ))
    findButton('Change plan').click()
    const dialog = getDialog()
    expect(dialog.querySelector('[data-mol-id="tier-modal-action-monthly"]')?.textContent).toBe(
      'Renew Monthly',
    )
    expect(dialog.querySelector('[data-mol-id="tier-modal-action-yearly"]')?.textContent).toBe(
      'Upgrade Yearly',
    )
    const modalPro = dialog.querySelector<HTMLButtonElement>(
      '[data-mol-id="tier-modal-action-pro_unconfigured"]',
    )
    const modalEnt = dialog.querySelector<HTMLButtonElement>(
      '[data-mol-id="tier-modal-action-enterprise"]',
    )
    expect(modalPro?.disabled).toBe(true)
    expect(modalPro?.textContent).toBe('Unavailable')
    expect(modalEnt?.disabled).toBe(true)
    expect(modalEnt?.textContent).toBe('Coming Soon')
  })
})
