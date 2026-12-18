// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setIconSet } from '@molecule/app-icons'
import { iconSet } from '@molecule/app-icons-molecule'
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

vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAuth: () => ({ user: { id: 'user-1', name: 'Ada', email: 'ada@example.test' }, logout }),
  useAuthClient: () => ({}),
  useChangePassword: () => ({ status: 'idle', error: null, changePassword, reset: vi.fn() }),
  useHttpClient: () => http,
  useNavigate: () => navigate,
  useProfileForm: () => ({
    formProps: {},
    register: () => ({ value: '', onChange: () => {}, onBlur: () => {} }),
    getError: () => undefined,
  }),
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>, options?: { defaultValue?: string }) =>
      (options?.defaultValue ?? key).replace(/\{\{(\w+)\}\}/g, (_, k: string) =>
        values && k in values ? String(values[k]) : `{{${k}}}`,
      ),
  }),
}))

vi.mock('@molecule/app-react/push', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  usePush: () => ({}),
}))

vi.mock('@molecule/app-push', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readCurrentDevicePushEnabled: async () => false,
  enablePushOnCurrentDevice: enablePush,
  disablePushOnCurrentDevice: disablePush,
}))

beforeEach(() => {
  setIconSet(iconSet)
  setClassMap(classMap)
  http.get.mockResolvedValue({ data: {} })
})

afterEach(() => {
  cleanup()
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

    render(
      <SettingsContainer onClose={onClose}>
        <LogOutDeleteSection
          onLogout={onLogout}
          onAfterLogout={onAfterLogout}
          redirectTo="/"
          showDelete={false}
        />
      </SettingsContainer>,
    )

    expect(screen.queryByRole('button', { name: 'Delete account' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))

    await waitFor(() => expect(onAfterLogout).toHaveBeenCalledTimes(1))
    expect(onLogout).toHaveBeenCalledTimes(1)
    expect(logout).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(navigate).not.toHaveBeenCalled()

    await act(async () => afterGate.resolve())
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(navigate).toHaveBeenCalledWith('/')
  })

  it('LogOutDeleteSection enforces typed confirmation, deletePasswordField, and custom onDelete', async () => {
    const onDelete = vi.fn().mockResolvedValue(undefined)
    const onAfterDelete = vi.fn().mockResolvedValue(undefined)
    const onClose = vi.fn()

    const { rerender } = render(
      <SettingsContainer onClose={onClose}>
        <LogOutDeleteSection
          confirmText="alice"
          confirmNormalizer={(v) => v.trim().toLowerCase()}
          deletePasswordField="currentPassword"
          requireTwoFactorOnDelete
          redirectTo="/"
        />
      </SettingsContainer>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Delete account' }))
    const dialog = screen.getByRole('dialog')
    const confirmInput = within(dialog).getByLabelText('Type alice to confirm')
    const passwordInput = within(dialog).getByLabelText('Password')
    const codeInput = within(dialog).getByLabelText('Authentication code')
    const form = passwordInput.closest('form')!

    fireEvent.change(confirmInput, { target: { value: 'bob' } })
    fireEvent.change(passwordInput, { target: { value: 'secret-pw' } })
    fireEvent.change(codeInput, { target: { value: '123456' } })
    fireEvent.submit(form)

    expect(await within(dialog).findByRole('alert')).toBeTruthy()
    expect(http.delete).not.toHaveBeenCalled()

    fireEvent.change(confirmInput, { target: { value: '  ALICE ' } })
    fireEvent.submit(form)

    await waitFor(() =>
      expect(http.delete).toHaveBeenCalledExactlyOnceWith('/api/users/user-1', {
        data: { currentPassword: 'secret-pw', twoFactorCode: '123456' },
      }),
    )
    expect(navigate).toHaveBeenCalledWith('/')

    vi.clearAllMocks()
    rerender(
      <SettingsContainer onClose={onClose}>
        <LogOutDeleteSection
          confirmText="alice"
          onDelete={onDelete}
          onAfterDelete={onAfterDelete}
          redirectTo="/"
        />
      </SettingsContainer>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Delete account' }))
    const d2 = screen.getByRole('dialog')
    fireEvent.change(within(d2).getByLabelText('Type alice to confirm'), {
      target: { value: 'alice' },
    })
    fireEvent.change(within(d2).getByLabelText('Password'), { target: { value: 'pw-2' } })
    fireEvent.submit(within(d2).getByLabelText('Password').closest('form')!)

    await waitFor(() =>
      expect(onDelete).toHaveBeenCalledExactlyOnceWith({
        userId: 'user-1',
        password: 'pw-2',
        confirmation: 'alice',
      }),
    )
    expect(http.delete).not.toHaveBeenCalled()
    expect(onAfterDelete).toHaveBeenCalledTimes(1)
  })

  it('AuthSection blocks closing recovery codes until acknowledged and supports password-gated setup + 2FA password change', async () => {
    const onChangePassword = vi.fn().mockResolvedValue(undefined)
    http.post
      .mockResolvedValueOnce({ data: { secret: 'SECRET-KEY' } })
      .mockResolvedValueOnce({ data: { recoveryCodes: ['REC-1', 'REC-2'] } })

    render(
      <AuthSection
        requirePasswordForTwoFactorSetup
        requireRecoveryAck
        requireTwoFactorOnPasswordChange="when-enabled"
        onChangePassword={onChangePassword}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Enable' }))
    const setupDialog = screen.getByRole('dialog')
    const setupPw = within(setupDialog).getByLabelText('Current password')
    fireEvent.change(setupPw, { target: { value: 'my-pass' } })
    fireEvent.submit(setupPw.closest('form')!)

    await waitFor(() =>
      expect(http.post).toHaveBeenCalledWith('/api/users/user-1/verify-two-factor', {
        action: 'setup',
        password: 'my-pass',
      }),
    )

    const tokenInput = await within(setupDialog).findByLabelText('Authentication code')
    fireEvent.change(tokenInput, { target: { value: '123456' } })
    fireEvent.submit(tokenInput.closest('form')!)

    expect(await within(setupDialog).findByText('REC-1')).toBeTruthy()
    // Cannot close via Done or modal Close button before acknowledging.
    fireEvent.click(within(setupDialog).getByRole('button', { name: 'Done' }))
    expect(within(setupDialog).getByRole('alert')).toBeTruthy()
    expect(within(setupDialog).getByText('REC-1')).toBeTruthy()

    fireEvent.click(within(setupDialog).getByRole('button', { name: 'Close' }))
    expect(within(setupDialog).getByText('REC-1')).toBeTruthy()

    // Check acknowledgment checkbox -> now Done closes cleanly.
    const ackCheckbox = within(setupDialog).getByRole('checkbox')
    fireEvent.click(ackCheckbox)
    fireEvent.click(within(setupDialog).getByRole('button', { name: 'Done' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    // Now 2FA is enabled, so Change Password requires a 2FA code.
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    const pwDialog = screen.getByRole('dialog')
    fireEvent.change(within(pwDialog).getByLabelText('Current Password'), {
      target: { value: 'old-pw' },
    })
    fireEvent.change(within(pwDialog).getByLabelText('New Password'), {
      target: { value: 'new-pw-1234' },
    })
    fireEvent.change(within(pwDialog).getByLabelText('Authentication code'), {
      target: { value: '654321' },
    })
    fireEvent.submit(within(pwDialog).getByLabelText('New Password').closest('form')!)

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

    render(<AuthSection twoFactorEnabled={true} requireTwoFactorOnPasswordChange="when-enabled" />)

    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    const pwDialog = screen.getByRole('dialog')
    fireEvent.change(within(pwDialog).getByLabelText('Current Password'), {
      target: { value: 'old-pw' },
    })
    fireEvent.change(within(pwDialog).getByLabelText('New Password'), {
      target: { value: 'new-pw-1234' },
    })
    fireEvent.change(within(pwDialog).getByLabelText('Authentication code'), {
      target: { value: '654321' },
    })
    fireEvent.submit(within(pwDialog).getByLabelText('New Password').closest('form')!)

    await waitFor(() =>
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

    render(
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
      </AccountSection>,
    )

    expect(screen.getByTestId('phone-row')).toBeTruthy()
    const firstInput = screen.getByLabelText('First name')
    fireEvent.change(firstInput, { target: { value: 'Augusta' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    // Non-sensitive edit saves immediately without re-auth modal.
    await waitFor(() =>
      expect(onSave).toHaveBeenCalledExactlyOnceWith({
        firstName: 'Augusta',
        lastName: 'Lovelace',
        backupEmail: 'old@example.test',
      }),
    )

    // Sensitive edit opens built-in Confirm Identity modal with password + 2FA.
    fireEvent.change(screen.getByLabelText('Backup email'), {
      target: { value: 'new@example.test' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    const reauthDialog = await screen.findByRole('dialog')
    fireEvent.change(within(reauthDialog).getByLabelText('Current password'), {
      target: { value: 'pw-reauth' },
    })
    fireEvent.change(within(reauthDialog).getByLabelText('Authentication code'), {
      target: { value: '112233' },
    })
    fireEvent.submit(within(reauthDialog).getByLabelText('Current password').closest('form')!)

    await waitFor(() =>
      expect(onSave).toHaveBeenNthCalledWith(2, {
        firstName: 'Augusta',
        lastName: 'Lovelace',
        backupEmail: 'new@example.test',
        currentPassword: 'pw-reauth',
        twoFactorCode: '112233',
      }),
    )
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('NotificationsSection supports onEnable, onDisable, and loadEnabled overrides', async () => {
    const loadEnabled = vi.fn().mockResolvedValue(false)
    const onEnable = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, reason: 'permission-denied' })
      .mockResolvedValueOnce(true)
    const onDisable = vi.fn().mockResolvedValue(true)
    const onToggle = vi.fn()

    render(
      <NotificationsSection
        loadEnabled={loadEnabled}
        onEnable={onEnable}
        onDisable={onDisable}
        onToggle={onToggle}
      />,
    )

    const toggle = screen.getByRole('switch', { name: 'Push notifications' })
    fireEvent.click(toggle)
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(enablePush).not.toHaveBeenCalled()
    expect(onToggle).not.toHaveBeenCalled()

    fireEvent.click(toggle)
    await waitFor(() => expect(onToggle).toHaveBeenNthCalledWith(1, true))
    expect(toggle.getAttribute('aria-checked')).toBe('true')

    fireEvent.click(toggle)
    await waitFor(() => expect(onToggle).toHaveBeenNthCalledWith(2, false))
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

    render(
      <DevicesSection
        allowRename
        onRename={onRename}
        onRevoke={onRevoke}
        keepRevokedVisible
        showCount
        showLastSeen
        headingId="devices-heading"
      />,
    )

    expect(await screen.findByText('Laptop')).toBeTruthy()
    expect(screen.getByText('2 devices')).toBeTruthy()
    expect(screen.getByText('3d ago')).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Devices' }).getAttribute('id')).toBe(
      'devices-heading',
    )
    expect(document.querySelector('[data-mol-id="device"][data-device-id="d1"]')).toBeTruthy()
    expect(document.querySelector('[data-mol-id="device"][data-device-id="d2"]')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Rename Phone' }))
    const dialog = screen.getByRole('dialog')
    const nameInput = within(dialog).getByLabelText('Device name')
    fireEvent.change(nameInput, { target: { value: 'Work Phone' } })
    fireEvent.submit(nameInput.closest('form')!)

    await waitFor(() =>
      expect(onRename).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: 'd1' }),
        'Work Phone',
      ),
    )
    expect(await screen.findByText('Work Phone')).toBeTruthy()

    // Revoke Laptop -> stays listed as "Device Revoked".
    fireEvent.click(screen.getByRole('button', { name: 'Revoke Laptop' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm revoke Laptop' }))
    await waitFor(() =>
      expect(onRevoke).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'd2' })),
    )
    expect(await screen.findByText('Device Revoked')).toBeTruthy()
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

    const { rerender } = render(
      <TiersUpgradeSection
        layout="cards"
        tiers={tiers}
        currentPlanKey="pro"
        currentPlanName="Pro"
        isFree={false}
        autoRenews={false}
        onSelectTier={onSelectTier}
        onCancel={onCancel}
      />,
    )

    expect(screen.getByText('Current')).toBeTruthy()
    expect(screen.getByText('Unlimited sends')).toBeTruthy()
    expect(screen.getByText('Expires Dec 31')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Downgrade' }))
    await waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByRole('button', { name: 'Renew' }))
    await waitFor(() =>
      expect(onSelectTier).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ planKey: 'pro' }),
        expect.objectContaining({ stripePriceId: 'price_pro' }),
      ),
    )

    expect(screen.getByRole('button', { name: 'Unavailable' }).hasAttribute('disabled')).toBe(true)

    // Custom composable layout reading useTiersUpgrade() from children (zero render* props).
    function CustomCardList() {
      const { tiers: ctxTiers, planKey, startCheckout } = useTiersUpgrade()
      return (
        <div>
          <span data-testid="ctx-plan">{planKey}</span>
          {ctxTiers.map((tier) => (
            <button
              key={tier.planKey}
              type="button"
              onClick={() =>
                void startCheckout(tier.prices[0]?.stripePriceId ?? '', tier, tier.prices[0])
              }
            >
              Custom {tier.name}
            </button>
          ))}
        </div>
      )
    }

    rerender(
      <TiersUpgradeSection
        layout="custom"
        tiers={tiers}
        currentPlanKey="pro"
        onSelectTier={onSelectTier}
      >
        <CustomCardList />
      </TiersUpgradeSection>,
    )

    expect(screen.getByTestId('ctx-plan').textContent).toBe('pro')
    fireEvent.click(screen.getByRole('button', { name: 'Custom Pro' }))
    await waitFor(() => expect(onSelectTier).toHaveBeenCalledTimes(2))
  })

  it('AuthSection renders local QR SVG + otpauth link from keyUrl, splits enable/disable password flags, enforces minPasswordLength, and auto-submits 6-digit codes', async () => {
    const onTwoFactorSetup = vi.fn().mockResolvedValue({
      keyUrl: 'otpauth://totp/App:user@example.com?secret=JBSWY3DPEHPK3PXP&issuer=App',
      secret: 'JBSWY3DPEHPK3PXP',
    })
    const onTwoFactorEnable = vi.fn().mockResolvedValue({})
    const onTwoFactorDisable = vi.fn().mockResolvedValue(undefined)
    const onChangePassword = vi.fn().mockResolvedValue(undefined)

    const { rerender } = render(
      <AuthSection
        dataMolId="custom-auth-section"
        twoFactorEnabled={false}
        requirePasswordForTwoFactorSetup
        requirePasswordForTwoFactorEnable={false}
        requirePasswordForTwoFactorDisable
        autoSubmitTwoFactorCode
        minPasswordLength={8}
        onChangePassword={onChangePassword}
        onTwoFactorSetup={onTwoFactorSetup}
        onTwoFactorEnable={onTwoFactorEnable}
        onTwoFactorDisable={onTwoFactorDisable}
      />,
    )

    expect(document.querySelector('[data-mol-id="custom-auth-section"]')).toBeTruthy()

    // Inline noValidate validation + minPasswordLength in Change Password modal.
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    let dialog = screen.getByRole('dialog')
    fireEvent.submit(dialog.querySelector('form')!)
    expect(await within(dialog).findByText('Enter your current password.')).toBeTruthy()
    fireEvent.change(within(dialog).getByLabelText('Current Password'), {
      target: { value: 'old-pass' },
    })
    fireEvent.change(within(dialog).getByLabelText('New Password'), {
      target: { value: 'short' },
    })
    fireEvent.submit(dialog.querySelector('form')!)
    expect(await within(dialog).findByText('Password must be at least 8 characters.')).toBeTruthy()
    expect(onChangePassword).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: /close/i }))

    // Enable 2FA: password asked on setup, NOT repeated on enable verify step; QR rendered locally from keyUrl with otpauth:// link; 6-digit code auto-submits.
    fireEvent.click(screen.getByRole('button', { name: 'Enable' }))
    dialog = screen.getByRole('dialog')
    fireEvent.submit(dialog.querySelector('form')!)
    expect(await within(dialog).findByText('Enter your current password.')).toBeTruthy()

    fireEvent.change(within(dialog).getByLabelText('Current password'), {
      target: { value: 'pw-once' },
    })
    fireEvent.submit(dialog.querySelector('form')!)
    await waitFor(() =>
      expect(onTwoFactorSetup).toHaveBeenCalledExactlyOnceWith({ password: 'pw-once' }),
    )

    const qrLink = (await within(dialog).findByLabelText(
      'Open in authenticator app',
    )) as HTMLAnchorElement
    expect(qrLink.getAttribute('href')).toBe(
      'otpauth://totp/App:user@example.com?secret=JBSWY3DPEHPK3PXP&issuer=App',
    )
    const qrImg = qrLink.querySelector('img')
    expect(qrImg?.getAttribute('src')).toMatch(/^data:image\/svg\+xml;charset=utf-8,/)
    // Password field is NOT shown again because requirePasswordForTwoFactorEnable is false.
    expect(within(dialog).queryByLabelText('Current password')).toBeNull()

    // Auto-submit on 6-digit code.
    fireEvent.change(within(dialog).getByLabelText('Authentication code'), {
      target: { value: '654321' },
    })
    await waitFor(() =>
      expect(onTwoFactorEnable).toHaveBeenCalledExactlyOnceWith({ token: '654321' }),
    )

    // Disable 2FA: STILL requires password because requirePasswordForTwoFactorDisable is true.
    rerender(
      <AuthSection
        dataMolId="custom-auth-section"
        twoFactorEnabled
        requirePasswordForTwoFactorSetup
        requirePasswordForTwoFactorEnable={false}
        requirePasswordForTwoFactorDisable
        onTwoFactorDisable={onTwoFactorDisable}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Disable' }))
    dialog = screen.getByRole('dialog')
    expect(within(dialog).getByLabelText('Current password')).toBeTruthy()
    fireEvent.change(within(dialog).getByLabelText('Authentication code'), {
      target: { value: '123456' },
    })
    fireEvent.submit(dialog.querySelector('form')!)
    expect(await within(dialog).findByText('Enter your current password.')).toBeTruthy()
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

    render(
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
      />,
    )

    expect(document.querySelector('[data-mol-id="custom-billing-section"]')).toBeTruthy()
    expect(document.querySelector('[data-mol-id="tier-price-monthly"]')?.textContent).toBe('$5/mo')
    expect(document.querySelector('[data-mol-id="tier-status-monthly"]')?.textContent).toBe(
      'Expires Jan 1',
    )
    const excluded = document.querySelector('[data-included="false"]')
    expect(excluded?.textContent).toContain('Custom domains')
    expect(excluded?.querySelector('[aria-label="Not included: Custom domains"]')).toBeTruthy()

    // Current non-auto-renewing tier marked unavailable shows disabled Unavailable button.
    const monthlyBtn = document.querySelector(
      '[data-mol-id="tier-action-monthly"]',
    ) as HTMLButtonElement | null
    expect(monthlyBtn?.disabled).toBe(true)
    expect(monthlyBtn?.textContent).toBe('Unavailable')

    // Purchase shows transient doneLabel ("Purchased!").
    fireEvent.click(screen.getByRole('button', { name: 'Purchase' }))
    await waitFor(() => expect(onSelectTier).toHaveBeenCalledTimes(1))
    expect(await screen.findByRole('button', { name: 'Purchased!' })).toBeTruthy()

    // Downgrade shows transient doneLabel ("Downgraded!").
    fireEvent.click(screen.getByRole('button', { name: 'Downgrade' }))
    await waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1))
    expect(await screen.findByRole('button', { name: 'Downgraded!' })).toBeTruthy()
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

    const { rerender } = render(
      <TiersUpgradeSection
        layout="summary"
        tiers={tiers}
        currentPlanKey="monthly"
        currentPlanName="Monthly"
        isFree={false}
        autoRenews={false}
        onSelectTier={onSelectTier}
      />,
    )

    // Summary row shows current tier statusNote AND Change plan, hiding Cancel because autoRenews is false.
    expect(document.querySelector('[data-mol-id="tier-status-monthly"]')?.textContent).toBe(
      'Expires Jan 1',
    )
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Change plan' }))

    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText('Save 20% billed annually')).toBeTruthy()
    expect(within(dialog).getByLabelText('Not included: Priority support')).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: 'Renew' })).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: 'Switch to Yearly' })).toBeTruthy()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Switch to Yearly' }))
    await waitFor(() =>
      expect(onSelectTier).toHaveBeenCalledWith(
        expect.objectContaining({ planKey: 'yearly' }),
        expect.objectContaining({ stripePriceId: 'price_yr' }),
      ),
    )

    // Custom layout can open the modal via useTiersUpgrade().openUpgradeModal().
    function CustomOpener() {
      const { openUpgradeModal } = useTiersUpgrade()
      return (
        <button type="button" onClick={openUpgradeModal}>
          Open plans
        </button>
      )
    }
    rerender(
      <TiersUpgradeSection
        layout="custom"
        tiers={tiers}
        currentPlanKey="free"
        currentPlanName="Free"
        isFree
        onSelectTier={onSelectTier}
      >
        <CustomOpener />
      </TiersUpgradeSection>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Open plans' }))
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Switch to Yearly' }),
    ).toBeTruthy()

    // Dev setup with only unavailable paid tiers shows disabled Unavailable button in summary.
    rerender(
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
      />,
    )
    const unavail = document.querySelector(
      '[data-mol-id="billing-unavailable"]',
    ) as HTMLButtonElement | null
    expect(unavail?.disabled).toBe(true)

    // Auto-renewing paid summary shows BOTH Change plan and Cancel.
    rerender(
      <TiersUpgradeSection
        layout="summary"
        tiers={tiers}
        currentPlanKey="monthly"
        currentPlanName="Monthly"
        isFree={false}
        autoRenews
        onSelectTier={onSelectTier}
      />,
    )
    expect(screen.getByRole('button', { name: 'Change plan' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy()
  })

  it('AuthSection defaults password re-auth on setup/disable, always shows recovery Copy/Download, and supports regenerate', async () => {
    const onTwoFactorRegenerated = vi.fn()
    http.post
      .mockResolvedValueOnce({ data: { secret: 'DEF-SEC' } })
      .mockResolvedValueOnce({ data: { twoFactorEnabled: true, recoveryCodes: ['AA11-BB22'] } })
      .mockResolvedValueOnce({ data: { recoveryCodes: ['CC33-DD44', 'EE55-FF66'] } })

    render(
      <AuthSection allowRegenerateRecoveryCodes onTwoFactorRegenerated={onTwoFactorRegenerated} />,
    )

    // Default Enable prompts for current password before setup, then code (no second password).
    fireEvent.click(screen.getByRole('button', { name: 'Enable' }))
    const setupPw = document.querySelector('#tf-setup-password') as HTMLInputElement
    expect(setupPw).toBeTruthy()
    fireEvent.change(setupPw, { target: { value: 'my-pass' } })
    fireEvent.submit(setupPw.closest('form')!)

    const tokenInput = await screen.findByLabelText('Authentication code')
    expect(document.querySelector('#tf-password')).toBeNull()
    fireEvent.change(tokenInput, { target: { value: '123456' } })
    fireEvent.submit(tokenInput.closest('form')!)

    // Recovery codes modal always renders Copy & Download even without requireRecoveryAck.
    expect(await screen.findByText('AA11-BB22')).toBeTruthy()
    expect(document.querySelector('[data-mol-id="two-factor-recovery-copy"]')).toBeTruthy()
    expect(document.querySelector('[data-mol-id="two-factor-recovery-download"]')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))

    // Regenerate recovery codes requires code + current password by default and shows fresh codes.
    fireEvent.click(document.querySelector('[data-mol-id="two-factor-regenerate"]')!)
    fireEvent.change(screen.getByLabelText('Authentication code'), { target: { value: '654321' } })
    const regenPw = document.querySelector('#tf-password') as HTMLInputElement
    expect(regenPw).toBeTruthy()
    fireEvent.change(regenPw, { target: { value: 'my-pass' } })
    fireEvent.submit(regenPw.closest('form')!)

    expect(await screen.findByText('CC33-DD44')).toBeTruthy()
    expect(http.post).toHaveBeenNthCalledWith(3, '/api/users/user-1/verify-two-factor', {
      action: 'regenerate',
      token: '654321',
      password: 'my-pass',
    })
    expect(onTwoFactorRegenerated).toHaveBeenCalledWith({
      recoveryCodes: ['CC33-DD44', 'EE55-FF66'],
    })
  })

  it('AccountSection and LogOutDeleteSection show inline validation errors via noValidate and forward dataMolId', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined)
    const onDelete = vi.fn().mockResolvedValue(undefined)

    render(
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
      </SettingsContainer>,
    )

    expect(document.querySelector('[data-mol-id="custom-account-section"]')).toBeTruthy()
    expect(document.querySelector('[data-mol-id="custom-logout-section"]')).toBeTruthy()

    // AccountSection: invalid email renders inline error without browser popover blocking submit.
    const emailInput = screen.getByLabelText('Backup email')
    fireEvent.change(emailInput, { target: { value: 'not-an-email' } })
    fireEvent.submit(emailInput.closest('form')!)
    expect(await screen.findByText('Enter a valid email address.')).toBeTruthy()

    // Valid sensitive change -> Confirm Identity modal validates missing password inline.
    fireEvent.change(emailInput, { target: { value: 'new@example.com' } })
    fireEvent.submit(emailInput.closest('form')!)
    const reauthDialog = await screen.findByRole('dialog')
    fireEvent.submit(reauthDialog.querySelector('form')!)
    expect(await within(reauthDialog).findByText('Enter your current password.')).toBeTruthy()
    fireEvent.change(within(reauthDialog).getByLabelText('Current password'), {
      target: { value: 'pw' },
    })
    fireEvent.submit(reauthDialog.querySelector('form')!)
    expect(await within(reauthDialog).findByText('Enter your authentication code.')).toBeTruthy()
    expect(onSave).not.toHaveBeenCalled()
    fireEvent.click(within(reauthDialog).getByRole('button', { name: /close/i }))

    // LogOutDeleteSection: validates missing password & 2FA code inline.
    fireEvent.click(screen.getByRole('button', { name: 'Delete account' }))
    const deleteDialog = screen.getByRole('dialog')
    fireEvent.submit(deleteDialog.querySelector('form')!)
    expect(await within(deleteDialog).findByText('Enter your current password.')).toBeTruthy()
    fireEvent.change(within(deleteDialog).getByLabelText('Password'), {
      target: { value: 'pw' },
    })
    fireEvent.submit(deleteDialog.querySelector('form')!)
    expect(await within(deleteDialog).findByText('Enter your authentication code.')).toBeTruthy()
    expect(onDelete).not.toHaveBeenCalled()
  })

  it('TiersUpgradeSection treats paid tiers missing stripePriceId as unavailable by default even with onSelectTier and allows unavailable: false opt-in', async () => {
    const onSelectTier = vi.fn().mockResolvedValue(undefined)

    // Summary layout: paid tier missing stripePriceId is unavailable even when onSelectTier is supplied.
    const { rerender } = render(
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
      />,
    )
    const summaryUnavail = document.querySelector(
      '[data-mol-id="billing-unavailable"]',
    ) as HTMLButtonElement | null
    expect(summaryUnavail?.disabled).toBe(true)
    expect(summaryUnavail?.textContent).toBe('Unavailable')
    expect(screen.queryByRole('button', { name: 'Upgrade' })).toBeNull()

    // Summary modal with mixed tiers: buyable tier is enabled and unconfigured tier renders disabled Unavailable.
    rerender(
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
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Upgrade' }))
    const mixedDialog = screen.getByRole('dialog')
    expect(
      (
        within(mixedDialog).getByRole('button', {
          name: 'Subscribe',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false)
    const modalUnavail = mixedDialog.querySelector(
      '[data-mol-id="tier-modal-action-enterprise"]',
    ) as HTMLButtonElement | null
    expect(modalUnavail?.disabled).toBe(true)
    expect(modalUnavail?.textContent).toBe('Unavailable')

    // Cards layout: null or empty stripePriceId renders disabled Unavailable, while unavailable: false opts in.
    rerender(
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
      />,
    )
    const proBtn = document.querySelector(
      '[data-mol-id="tier-action-pro"]',
    ) as HTMLButtonElement | null
    const teamBtn = document.querySelector(
      '[data-mol-id="tier-action-team"]',
    ) as HTMLButtonElement | null
    const customBtn = document.querySelector(
      '[data-mol-id="tier-action-custom"]',
    ) as HTMLButtonElement | null
    expect(proBtn?.disabled).toBe(true)
    expect(proBtn?.textContent).toBe('Unavailable')
    expect(teamBtn?.disabled).toBe(true)
    expect(teamBtn?.textContent).toBe('Unavailable')
    expect(customBtn?.disabled).toBe(false)
    expect(customBtn?.textContent).toBe('Subscribe')
    fireEvent.click(customBtn!)
    await waitFor(() =>
      expect(onSelectTier).toHaveBeenCalledWith(
        expect.objectContaining({ planKey: 'custom' }),
        expect.objectContaining({ priceLabel: '$15/mo' }),
      ),
    )

    // Summary layout: unavailable: false allows non-Stripe onSelectTier checkout through the modal.
    rerender(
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
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Upgrade' }))
    const optInDialog = screen.getByRole('dialog')
    fireEvent.click(within(optInDialog).getByRole('button', { name: 'Subscribe' }))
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

    const { rerender } = render(
      <TiersUpgradeSection
        layout="cards"
        tiers={tiers}
        currentPlanKey="monthly"
        currentPlanName="Monthly"
        isFree={false}
        autoRenews={false}
        onSelectTier={onSelectTier}
        onCancel={onCancel}
      />,
    )

    const freeBtn = document.querySelector(
      '[data-mol-id="tier-action-free"]',
    ) as HTMLButtonElement | null
    const monthlyBtn = document.querySelector(
      '[data-mol-id="tier-action-monthly"]',
    ) as HTMLButtonElement | null
    const yearlyBtn = document.querySelector(
      '[data-mol-id="tier-action-yearly"]',
    ) as HTMLButtonElement | null
    const proBtn = document.querySelector(
      '[data-mol-id="tier-action-pro_unconfigured"]',
    ) as HTMLButtonElement | null
    const enterpriseBtn = document.querySelector(
      '[data-mol-id="tier-action-enterprise"]',
    ) as HTMLButtonElement | null

    expect(freeBtn?.textContent).toBe('Switch to Free')
    expect(monthlyBtn?.textContent).toBe('Renew Monthly')
    expect(yearlyBtn?.textContent).toBe('Upgrade Yearly')
    expect(proBtn?.disabled).toBe(true)
    expect(proBtn?.textContent).toBe('Unavailable')
    expect(enterpriseBtn?.disabled).toBe(true)
    expect(enterpriseBtn?.textContent).toBe('Coming Soon')

    fireEvent.click(freeBtn!)
    await waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1))
    fireEvent.click(monthlyBtn!)
    await waitFor(() => expect(onSelectTier).toHaveBeenCalledTimes(1))
    fireEvent.click(yearlyBtn!)
    await waitFor(() => expect(onSelectTier).toHaveBeenCalledTimes(2))

    // Summary modal applies the exact same per-state actionLabels and never overwrites Unavailable with actionLabel.
    rerender(
      <TiersUpgradeSection
        layout="summary"
        tiers={tiers}
        currentPlanKey="monthly"
        currentPlanName="Monthly"
        isFree={false}
        autoRenews={false}
        onSelectTier={onSelectTier}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Change plan' }))
    const dialog = screen.getByRole('dialog')
    expect(dialog.querySelector('[data-mol-id="tier-modal-action-monthly"]')?.textContent).toBe(
      'Renew Monthly',
    )
    expect(dialog.querySelector('[data-mol-id="tier-modal-action-yearly"]')?.textContent).toBe(
      'Upgrade Yearly',
    )
    const modalPro = dialog.querySelector(
      '[data-mol-id="tier-modal-action-pro_unconfigured"]',
    ) as HTMLButtonElement | null
    const modalEnt = dialog.querySelector(
      '[data-mol-id="tier-modal-action-enterprise"]',
    ) as HTMLButtonElement | null
    expect(modalPro?.disabled).toBe(true)
    expect(modalPro?.textContent).toBe('Unavailable')
    expect(modalEnt?.disabled).toBe(true)
    expect(modalEnt?.textContent).toBe('Coming Soon')
  })
})
