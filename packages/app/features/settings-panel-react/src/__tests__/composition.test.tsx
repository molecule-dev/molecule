// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setIconSet } from '@molecule/app-icons'
import { iconSet } from '@molecule/app-icons-molecule'
import { setClassMap } from '@molecule/app-ui'
import { classMap } from '@molecule/app-ui-tailwind'

import {
  AccountSection,
  AppearanceSection,
  AuthSection,
  BillingSection,
  DevicesSection,
  LogOutDeleteSection,
  SettingsContainer,
  SettingsSection,
  ThisDeviceSection,
  TiersUpgradeSection,
} from '../index.js'
import { NotificationsSection } from '../notifications.js'

const { http, logout, navigate, enablePush, disablePush } = vi.hoisted(() => ({
  http: { get: vi.fn(), post: vi.fn(), delete: vi.fn() },
  logout: vi.fn(),
  navigate: vi.fn(),
  enablePush: vi.fn(),
  disablePush: vi.fn(),
}))

vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAuth: () => ({ user: { id: 'user-1' }, logout }),
  useAuthClient: () => ({}),
  useChangePassword: () => ({ status: 'idle' }),
  useDevice: () => ({ deviceInfo: { os: {}, browser: {} }, isOnline: () => true }),
  useHttpClient: () => http,
  useNavigate: () => navigate,
  useProfileForm: () => ({
    formProps: {},
    register: () => ({ value: '', onChange: () => {}, onBlur: () => {} }),
    getError: () => undefined,
  }),
  useTheme: () => ({ mode: 'light', toggleTheme: vi.fn() }),
  useTranslation: () => ({
    t: (key: string, _values?: unknown, options?: { defaultValue?: string }) =>
      options?.defaultValue ?? key,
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

describe('settings panel composition', () => {
  it('composes children and classes in every settings section', async () => {
    const sections = [
      <AccountSection key="account" className="custom-account">
        Account content
      </AccountSection>,
      <AppearanceSection key="appearance" className="custom-appearance">
        Appearance content
      </AppearanceSection>,
      <AuthSection key="auth" className="custom-auth">
        Auth content
      </AuthSection>,
      <BillingSection key="billing" upgradeTo="/pricing" className="custom-billing">
        Billing content
      </BillingSection>,
      <DevicesSection key="devices" className="custom-devices">
        Devices content
      </DevicesSection>,
      <LogOutDeleteSection key="actions" className="custom-actions">
        Actions content
      </LogOutDeleteSection>,
      <NotificationsSection key="notifications" className="custom-notifications">
        Notifications content
      </NotificationsSection>,
      <ThisDeviceSection key="device" className="custom-device">
        Current device content
      </ThisDeviceSection>,
      <TiersUpgradeSection key="tiers" className="custom-tiers">
        Tiers content
      </TiersUpgradeSection>,
    ]
    const { container } = render(
      <SettingsContainer onClose={vi.fn()} className="custom-container">
        {sections}
      </SettingsContainer>,
    )
    expect(container.firstElementChild?.classList.contains('custom-container')).toBe(true)
    for (const section of sections) {
      const { className, children } = section.props
      expect(container.querySelector(`section.${className}`)?.lastChild?.textContent).toBe(children)
    }
    expect(
      screen.getByRole('switch', { name: 'Toggle theme' }).closest('section')?.textContent,
    ).toContain('Dark modeAppearance content')
    await act(async () => {})
  })

  it('renders a custom settings section', () => {
    const { rerender } = render(
      <SettingsSection
        title="Reading"
        headingId="reading-heading"
        description="Change text size"
        className="reading"
        dataMolId="reading-settings"
      >
        <button type="button">Larger text</button>
      </SettingsSection>,
    )
    const heading = screen.getByRole('heading', { name: 'Reading', level: 3 })
    const section = heading.closest('section')
    expect(heading.getAttribute('id')).toBe('reading-heading')
    expect(section?.getAttribute('aria-labelledby')).toBe('reading-heading')
    expect(section?.getAttribute('data-mol-id')).toBe('reading-settings')
    expect(section?.classList.contains('reading')).toBe(true)
    expect(section?.classList.contains(classMap.sp('mb', 4))).toBe(false)
    expect(section?.textContent).toBe('ReadingChange text sizeLarger text')
    rerender(<SettingsSection>Custom settings</SettingsSection>)
    expect(screen.queryByRole('heading')).toBeNull()
    expect(screen.getByText('Custom settings').tagName).toBe('SECTION')
  })

  it('requires a password for two-factor changes and shows recovery codes', async () => {
    const endpoint = '/api/users/user-1/verify-two-factor'
    const result = { twoFactorEnabled: true, recoveryCodes: ['code-one', 'code-two'] }
    http.post
      .mockResolvedValueOnce({ data: { secret: 'example-secret' } })
      .mockResolvedValueOnce({ data: result })
      .mockResolvedValueOnce({ data: { twoFactorEnabled: false } })
    const onTwoFactorEnabled = vi.fn()
    render(
      <AuthSection
        requirePasswordForTwoFactorSetup={false}
        requirePasswordForTwoFactor
        onTwoFactorEnabled={onTwoFactorEnabled}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Enable' }))
    const token = await screen.findByLabelText('Authentication code')
    const password = screen.getByLabelText('Current password')
    expect(password.hasAttribute('required')).toBe(true)
    fireEvent.change(token, { target: { value: '123456' } })
    fireEvent.submit(token.closest('form')!)
    expect(http.post).toHaveBeenCalledExactlyOnceWith(endpoint, { action: 'setup' })
    fireEvent.change(password, { target: { value: 'example-password' } })
    fireEvent.submit(token.closest('form')!)
    expect((await screen.findAllByRole('listitem')).map((item) => item.textContent)).toEqual(
      result.recoveryCodes,
    )
    expect(http.post).toHaveBeenNthCalledWith(2, endpoint, {
      action: 'enable',
      token: '123456',
      password: 'example-password',
    })
    expect(onTwoFactorEnabled).toHaveBeenCalledExactlyOnceWith(result)
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(screen.queryByText('code-one')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Disable' }))
    const dialog = screen.getByRole('dialog')
    const disablePassword = within(dialog).getByLabelText<HTMLInputElement>('Current password')
    expect(disablePassword.value).toBe('')
    fireEvent.change(disablePassword, { target: { value: 'example-password' } })
    fireEvent.change(within(dialog).getByLabelText('Authentication code'), {
      target: { value: '654321' },
    })
    fireEvent.submit(disablePassword.closest('form')!)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(http.post).toHaveBeenNthCalledWith(3, endpoint, {
      action: 'disable',
      token: '654321',
      password: 'example-password',
    })
    expect(onTwoFactorEnabled).toHaveBeenCalledTimes(1)
  })

  it('awaits the sign-out hooks in order', async () => {
    const gate = deferred<void>()
    const onBeforeLogout = vi
      .fn()
      .mockRejectedValueOnce(new Error('Cancelled'))
      .mockReturnValueOnce(gate.promise)
    const onAfterLogout = vi.fn()
    const onClose = vi.fn()
    render(
      <SettingsContainer onClose={onClose}>
        <LogOutDeleteSection onBeforeLogout={onBeforeLogout} onAfterLogout={onAfterLogout} />
      </SettingsContainer>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(logout).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(onBeforeLogout).toHaveBeenCalledTimes(2)
    expect(logout).not.toHaveBeenCalled()
    await act(async () => gate.resolve())
    expect(logout).toHaveBeenCalledBefore(onAfterLogout)
    expect(onAfterLogout).toHaveBeenCalledBefore(onClose)
    expect(onClose).toHaveBeenCalledBefore(navigate)
    expect(navigate).toHaveBeenCalledWith('/login')
  })

  it('awaits the delete hook and sends the required two-factor code', async () => {
    const dismissed = deferred<void>()
    const gate = deferred<void>()
    const onBeforeDelete = vi
      .fn()
      .mockReturnValueOnce(dismissed.promise)
      .mockReturnValueOnce(gate.promise)
    render(
      <SettingsContainer onClose={vi.fn()}>
        <LogOutDeleteSection requireTwoFactorOnDelete onBeforeDelete={onBeforeDelete} />
      </SettingsContainer>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Delete account' }))
    const dialog = screen.getByRole('dialog')
    const password = within(dialog).getByLabelText('Password')
    const code = within(dialog).getByLabelText('Authentication code')
    const form = password.closest('form')!
    expect(code.hasAttribute('required')).toBe(true)
    fireEvent.change(password, { target: { value: 'example-password' } })
    fireEvent.submit(form)
    expect(onBeforeDelete).not.toHaveBeenCalled()
    fireEvent.change(code, { target: { value: ' 123456 ' } })
    fireEvent.submit(form)
    expect(onBeforeDelete).toHaveBeenCalledTimes(1)
    expect(http.delete).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete account' }))
    await act(async () => dismissed.resolve())
    expect(http.delete).not.toHaveBeenCalled()

    const reopened = screen.getByRole('dialog')
    const reopenedCode = within(reopened).getByLabelText<HTMLInputElement>('Authentication code')
    expect(reopenedCode.value).toBe('')
    fireEvent.change(reopenedCode, { target: { value: ' 123456 ' } })
    fireEvent.submit(reopenedCode.closest('form')!)
    expect(onBeforeDelete).toHaveBeenCalledTimes(2)
    expect(http.delete).not.toHaveBeenCalled()
    await act(async () => gate.resolve())
    expect(http.delete).toHaveBeenCalledExactlyOnceWith('/api/users/user-1', {
      data: { password: 'example-password', twoFactorCode: '123456' },
    })
    expect(http.delete).toHaveBeenCalledBefore(logout)
  })

  it('notifies after a successful push toggle', async () => {
    enablePush
      .mockResolvedValueOnce({ ok: false, reason: 'permission-denied' })
      .mockResolvedValueOnce({ ok: true })
    disablePush.mockResolvedValueOnce({ ok: true })
    const onToggle = vi.fn()
    render(<NotificationsSection onToggle={onToggle} />)
    const toggle = screen.getByRole('switch', { name: 'Push notifications' })
    expect(onToggle).not.toHaveBeenCalled()
    fireEvent.click(toggle)
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(onToggle).not.toHaveBeenCalled()
    fireEvent.click(toggle)
    await waitFor(() => expect(onToggle).toHaveBeenNthCalledWith(1, true))
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(toggle)
    await waitFor(() => expect(onToggle).toHaveBeenNthCalledWith(2, false))
    expect(toggle.getAttribute('aria-checked')).toBe('false')
  })
})
