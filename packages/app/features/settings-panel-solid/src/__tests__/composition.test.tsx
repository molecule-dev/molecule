// @vitest-environment jsdom

import '@molecule/app-framework-conformance/ui/setup'
import type { JSX } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createJWTAuthClient } from '@molecule/app-auth'
import type * as AppSolid from '@molecule/app-solid'
import { MoleculeProvider } from '@molecule/app-solid'
import type * as AppSolidPush from '@molecule/app-solid/push'
import { getClassMap } from '@molecule/app-ui'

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

const user = { id: 'user-1', name: 'Ada', email: 'ada@example.test' }
const transport = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
  logout: vi.fn(),
  navigate: vi.fn(),
}))
const push = vi.hoisted(() => ({
  requestPermission: vi.fn(),
  register: vi.fn(),
  unregister: vi.fn(),
}))

vi.mock('@molecule/app-solid', async (importOriginal) => ({
  ...(await importOriginal<typeof AppSolid>()),
  useAuth: () => ({ user: () => user, logout: transport.logout }),
  useDevice: () => ({ deviceInfo: { os: {}, browser: {} }, isOnline: () => true }),
  useHttpClient: () => transport,
  useRouter: () => ({ navigate: transport.navigate }),
  useTheme: () => ({ mode: () => 'light', toggleTheme: vi.fn() }),
}))
vi.mock('@molecule/app-solid/push', async (importOriginal) => ({
  ...(await importOriginal<typeof AppSolidPush>()),
  usePush: () => push,
}))

const disposers: Array<() => void> = []
function mount(content: () => JSX.Element): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const auth = createJWTAuthClient<Record<string, unknown>>({ autoRefresh: false })
  auth.setSession({
    accessToken: [btoa('{}'), btoa(JSON.stringify({ exp: 9999999999 })), 'signature'].join('.'),
    user,
  })
  vi.spyOn(auth, 'validateSession').mockResolvedValue(undefined)
  const dispose = render(() => <MoleculeProvider auth={auth}>{content()}</MoleculeProvider>, host)
  disposers.push(() => {
    dispose()
    host.remove()
  })
  return host
}

function find<T extends Element>(selector: string): T {
  const element = document.querySelector<T>(selector)
  if (!element) throw new Error(`Missing ${selector}`)
  return element
}

function click(id: string): void {
  find<HTMLElement>(`[data-mol-id="${id}"]`).click()
}

function enter(selector: string, value: string): void {
  const field = find<HTMLInputElement>(selector)
  field.value = value
  field.dispatchEvent(new Event('input', { bubbles: true }))
}

function submit(): void {
  find('[role="dialog"] form').dispatchEvent(
    new Event('submit', { bubbles: true, cancelable: true }),
  )
}

beforeEach(() => {
  vi.resetAllMocks()
  transport.get.mockResolvedValue({ data: {} })
})
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  vi.restoreAllMocks()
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
  it('composes children and classes in every settings section', () => {
    const host = mount(() => (
      <SettingsContainer onClose={vi.fn()} className="custom-container">
        <AccountSection className="custom-account">
          <form>Custom account</form>
        </AccountSection>
        <AppearanceSection className="custom-appearance">
          <p>Custom appearance</p>
        </AppearanceSection>
        <AuthSection className="custom-auth">
          <p>Custom auth</p>
        </AuthSection>
        <BillingSection className="custom-billing" upgradeTo="/pricing">
          <p>Custom billing</p>
        </BillingSection>
        <DevicesSection className="custom-devices">
          <p>Custom devices</p>
        </DevicesSection>
        <LogOutDeleteSection className="custom-logout">
          <p>Custom logout</p>
        </LogOutDeleteSection>
        <NotificationsSection className="custom-notifications">
          <p>Custom notifications</p>
        </NotificationsSection>
        <ThisDeviceSection className="custom-device">
          <p>Custom device</p>
        </ThisDeviceSection>
        <TiersUpgradeSection className="custom-tiers">
          <p>Custom tiers</p>
        </TiersUpgradeSection>
      </SettingsContainer>
    ))
    const cm = getClassMap()
    expect(host.firstElementChild?.className).toBe(
      cm.cn(cm.sp('p', 6), cm.stack(4), 'custom-container'),
    )
    for (const name of [
      'account',
      'appearance',
      'auth',
      'billing',
      'devices',
      'logout',
      'notifications',
      'device',
      'tiers',
    ]) {
      expect(find(`section.custom-${name}`).lastElementChild?.textContent).toBe(`Custom ${name}`)
    }
    expect(find('section.custom-account > form + form').textContent).toBe('Custom account')
    expect(find('section.custom-logout').className).toBe(cm.cn(cm.stack(3), 'custom-logout'))
  })

  it('renders a custom settings section', () => {
    const host = mount(() => (
      <>
        <SettingsSection
          title="Reading preferences"
          headingId="reading-heading"
          description="Choose a text size."
          className="reading-preferences"
          dataMolId="reading"
        >
          <button type="button">Text size</button>
        </SettingsSection>
        <SettingsSection headingId="ignored-without-title">
          <div>Custom content</div>
        </SettingsSection>
      </>
    ))
    const cm = getClassMap()
    const section = find('section[data-mol-id="reading"]')
    expect(section.className).toBe(
      cm.cn(
        cm.borderWidth(1),
        cm.borderColor('border'),
        cm.cornerRadius('xl'),
        cm.sp('p', 4),
        'reading-preferences',
      ),
    )
    expect(section.classList.contains(cm.sp('mb', 4))).toBe(false)
    expect(section.getAttribute('aria-labelledby')).toBe('reading-heading')
    expect(section.querySelector('h3')?.getAttribute('id')).toBe('reading-heading')
    expect(
      Array.from(section.children, (element) => [element.tagName, element.textContent]),
    ).toEqual([
      ['H3', 'Reading preferences'],
      ['P', 'Choose a text size.'],
      ['BUTTON', 'Text size'],
    ])
    expect(host.lastElementChild?.hasAttribute('data-mol-id')).toBe(false)
    expect(host.lastElementChild?.hasAttribute('aria-labelledby')).toBe(false)
    expect(host.lastElementChild?.classList.contains(cm.sp('mb', 4))).toBe(false)
    expect(host.lastElementChild?.children).toHaveLength(1)
  })

  it('requires a password for two-factor changes and shows recovery codes', async () => {
    const result = { recoveryCodes: ['recovery-one', 'recovery-two'], enabled: true }
    const onTwoFactorEnabled = vi.fn()
    transport.post
      .mockResolvedValueOnce({ data: { QRImageUrl: '/qr.png' } })
      .mockResolvedValueOnce({ data: result })
      .mockResolvedValueOnce({ data: {} })
    mount(() => (
      <AuthSection
        requirePasswordForTwoFactorSetup={false}
        requirePasswordForTwoFactor
        onTwoFactorEnabled={onTwoFactorEnabled}
      />
    ))
    click('two-factor-enable')
    await vi.waitFor(() => expect(find<HTMLInputElement>('#tf-password').required).toBe(true))
    expect(find<HTMLInputElement>('#tf-password').autocomplete).toBe('current-password')
    expect(transport.post).toHaveBeenNthCalledWith(1, '/api/users/user-1/verify-two-factor', {
      action: 'setup',
    })
    enter('#tf-token', '123456')
    submit()
    expect(transport.post).toHaveBeenCalledTimes(1)
    enter('#tf-password', 'current password')
    submit()
    await vi.waitFor(() => expect(onTwoFactorEnabled).toHaveBeenCalledExactlyOnceWith(result))
    expect(transport.post).toHaveBeenNthCalledWith(2, '/api/users/user-1/verify-two-factor', {
      action: 'enable',
      token: '123456',
      password: 'current password',
    })
    expect(
      Array.from(document.querySelectorAll('[role="dialog"] li'), (node) => node.textContent),
    ).toEqual(result.recoveryCodes)
    expect(document.querySelector('[role="dialog"] form')).toBeNull()
    click('two-factor-recovery-done')
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    click('two-factor-disable')
    expect(find<HTMLInputElement>('#tf-password').value).toBe('')
    enter('#tf-token', '234567')
    enter('#tf-password', 'current password')
    submit()
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull())
    expect(transport.post).toHaveBeenNthCalledWith(3, '/api/users/user-1/verify-two-factor', {
      action: 'disable',
      token: '234567',
      password: 'current password',
    })
    expect(onTwoFactorEnabled).toHaveBeenCalledTimes(1)
  })

  it('awaits the sign-out hooks in order', async () => {
    const before = deferred<void>()
    const order: string[] = []
    const onBeforeLogout = vi
      .fn()
      .mockRejectedValueOnce(new Error('cancel sign-out'))
      .mockImplementationOnce(() => {
        order.push('before')
        return before.promise
      })
    transport.logout.mockImplementation(() => {
      order.push('logout')
    })
    transport.navigate.mockImplementation(() => {
      order.push('navigate')
    })
    mount(() => (
      <SettingsContainer onClose={() => order.push('close')}>
        <LogOutDeleteSection
          onBeforeLogout={onBeforeLogout}
          onAfterLogout={() => {
            order.push('after')
          }}
        />
      </SettingsContainer>
    ))
    click('user-menu-logout')
    await vi.waitFor(() =>
      expect(find('[role="alert"]').textContent).toContain('Failed to sign out.'),
    )
    expect(order).toEqual([])
    click('user-menu-logout')
    expect(order).toEqual(['before'])
    before.resolve()
    await vi.waitFor(() =>
      expect(order).toEqual(['before', 'logout', 'after', 'close', 'navigate']),
    )
    expect(transport.navigate).toHaveBeenCalledExactlyOnceWith('/login')
  })

  it('awaits the delete hook and sends the required two-factor code', async () => {
    const cancelled = deferred<void>()
    const before = deferred<void>()
    const onBeforeDelete = vi
      .fn()
      .mockRejectedValueOnce(new Error('cancel delete'))
      .mockReturnValueOnce(cancelled.promise)
      .mockReturnValueOnce(before.promise)
    const onAfterLogout = vi.fn()
    const onClose = vi.fn()
    mount(() => (
      <SettingsContainer onClose={onClose}>
        <LogOutDeleteSection
          requireTwoFactorOnDelete
          onBeforeDelete={onBeforeDelete}
          onAfterLogout={onAfterLogout}
        />
      </SettingsContainer>
    ))
    click('user-menu-delete-account')
    const code = find<HTMLInputElement>('#delete-two-factor-code')
    expect(code.required).toBe(true)
    expect(code.autocomplete).toBe('one-time-code')
    enter('#delete-pw', 'current password')
    enter('#delete-two-factor-code', '  ')
    submit()
    expect(onBeforeDelete).not.toHaveBeenCalled()
    enter('#delete-two-factor-code', ' 234567 ')
    submit()
    await vi.waitFor(() =>
      expect(find('[role="alert"]').textContent).toContain('Failed to delete account.'),
    )
    expect(transport.delete).not.toHaveBeenCalled()
    submit()
    expect(onBeforeDelete).toHaveBeenCalledTimes(2)
    expect(transport.delete).not.toHaveBeenCalled()
    find('[role="dialog"]').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    )
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    click('user-menu-delete-account')
    expect(find<HTMLInputElement>('#delete-two-factor-code').value).toBe('')
    cancelled.resolve()
    await vi.waitFor(() =>
      expect(find<HTMLButtonElement>('[role="dialog"] button[type="submit"]').disabled).toBe(false),
    )
    expect(transport.delete).not.toHaveBeenCalled()
    enter('#delete-two-factor-code', ' 234567 ')
    submit()
    expect(onBeforeDelete).toHaveBeenCalledTimes(3)
    expect(transport.delete).not.toHaveBeenCalled()
    before.resolve()
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(transport.delete).toHaveBeenCalledExactlyOnceWith('/api/users/user-1', {
      data: { password: 'current password', twoFactorCode: '234567' },
    })
    expect(onAfterLogout).not.toHaveBeenCalled()
  })

  it('notifies after a successful push toggle', async () => {
    const onToggle = vi.fn()
    const save = deferred<{ data: object }>()
    push.requestPermission.mockResolvedValueOnce('denied').mockResolvedValueOnce('granted')
    push.register.mockResolvedValue({ platform: 'web', value: '{"endpoint":"example"}' })
    transport.get.mockImplementation(async (path: string) => ({
      data: path.endsWith('public-key')
        ? { publicKey: 'key' }
        : [{ id: 'this-device', isCurrent: true }],
    }))
    transport.patch.mockReturnValueOnce(save.promise).mockResolvedValueOnce({ data: {} })
    mount(() => <NotificationsSection onToggle={onToggle} />)
    expect(onToggle).not.toHaveBeenCalled()
    click('settings-push-toggle')
    await vi.waitFor(() =>
      expect(find('[role="alert"]').textContent).toContain('permission was denied'),
    )
    expect(onToggle).not.toHaveBeenCalled()
    click('settings-push-toggle')
    await vi.waitFor(() => expect(transport.patch).toHaveBeenCalledTimes(1))
    expect(onToggle).not.toHaveBeenCalled()
    save.resolve({ data: {} })
    await vi.waitFor(() => expect(onToggle).toHaveBeenCalledExactlyOnceWith(true))
    click('settings-push-toggle')
    await vi.waitFor(() => expect(onToggle.mock.calls).toEqual([[true], [false]]))
  })
})
