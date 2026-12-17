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

describe('settings panel extensibility', () => {
  it('LogOutDeleteSection awaits onAfterLogout, supports custom onLogout and redirectTo', async () => {
    const afterGate = Promise.withResolvers<void>()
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
    expect(screen.getByText('2')).toBeTruthy()
    expect(screen.getByText('3d ago')).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Devices' }).getAttribute('id')).toBe(
      'devices-heading',
    )

    const renameButtons = screen.getAllByRole('button', { name: 'Rename' })
    fireEvent.click(renameButtons[0])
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
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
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
})
