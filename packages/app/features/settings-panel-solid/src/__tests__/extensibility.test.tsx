// @vitest-environment jsdom

import { For, type JSX } from 'solid-js'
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

describe('settings panel extensibility', () => {
  it('LogOutDeleteSection awaits onAfterLogout, supports custom onLogout and redirectTo', async () => {
    const afterGate = Promise.withResolvers<void>()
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
    expect(document.querySelector('[data-mol-id="device-count"]')?.textContent).toBe('2')
    expect(document.body.textContent).toContain('3d ago')
    expect(document.querySelector('h3')?.getAttribute('id')).toBe('devices-heading')
    expect(document.querySelector('section')?.getAttribute('aria-labelledby')).toBe(
      'devices-heading',
    )

    const renameButtons = document.querySelectorAll<HTMLButtonElement>(
      '[data-mol-id="device-rename"]',
    )
    renameButtons[0].click()
    const dialog = getDialog()
    const nameInput = findInputByLabel('Device name', dialog)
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
    document.querySelector<HTMLButtonElement>('[data-mol-id="device-revoke"]')!.click()
    document.querySelector<HTMLButtonElement>('[data-mol-id="device-revoke-confirm"]')!.click()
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
})
