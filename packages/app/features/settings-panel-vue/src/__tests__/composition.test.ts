// @vitest-environment jsdom

import '@molecule/app-framework-conformance/ui/setup'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, type VNodeChild } from 'vue'

import { createJWTAuthClient, type UserProfile } from '@molecule/app-auth'
import { getClassMap } from '@molecule/app-ui'
import type * as AppVue from '@molecule/app-vue'
import { createAuthPlugin } from '@molecule/app-vue'
import type * as AppVuePush from '@molecule/app-vue/push'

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

vi.mock('@molecule/app-vue', async (importOriginal) => ({
  ...(await importOriginal<typeof AppVue>()),
  useAuth: () => ({ user: ref(user), logout: transport.logout }),
  useDevice: () => ({ deviceInfo: { os: {}, browser: {} }, isOnline: () => true }),
  useHttpClient: () => transport,
  useRouter: () => ({ navigate: transport.navigate }),
  useTheme: () => ({ mode: ref('light'), toggleTheme: vi.fn() }),
}))
vi.mock('@molecule/app-vue/push', async (importOriginal) => ({
  ...(await importOriginal<typeof AppVuePush>()),
  usePush: () => push,
}))

const disposers: Array<() => void> = []
async function mount(render: () => VNodeChild): Promise<HTMLElement> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({ render })
  const auth = createJWTAuthClient<UserProfile>({ autoRefresh: false })
  auth.setSession({
    accessToken: [btoa('{}'), btoa(JSON.stringify({ exp: 9999999999 })), 'signature'].join('.'),
    user,
  })
  vi.spyOn(auth, 'validateSession').mockResolvedValue(undefined)
  app.use(createAuthPlugin(auth))
  app.mount(host)
  disposers.push(() => {
    app.unmount()
    host.remove()
  })
  await nextTick()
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

async function enter(selector: string, value: string): Promise<void> {
  const field = find<HTMLInputElement>(selector)
  field.value = value
  field.dispatchEvent(new Event('input', { bubbles: true }))
  await nextTick()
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
  it('composes children and classes in every settings section', async () => {
    const host = await mount(() =>
      h(SettingsContainer, {
        onClose: vi.fn(),
        className: 'custom-container',
        children: [
          h(AccountSection, { className: 'custom-account' }, () => h('form', 'Custom account')),
          h(AppearanceSection, {
            className: 'custom-appearance',
            children: h('p', 'Custom appearance'),
          }),
          h(AuthSection, { className: 'custom-auth' }, () => h('p', 'Custom auth')),
          h(BillingSection, { className: 'custom-billing', upgradeTo: '/pricing' }, () =>
            h('p', 'Custom billing'),
          ),
          h(DevicesSection, { className: 'custom-devices' }, () => h('p', 'Custom devices')),
          h(LogOutDeleteSection, { className: 'custom-logout' }, () => h('p', 'Custom logout')),
          h(NotificationsSection, { className: 'custom-notifications' }, () =>
            h('p', 'Custom notifications'),
          ),
          h(ThisDeviceSection, { className: 'custom-device' }, () => h('p', 'Custom device')),
          h(TiersUpgradeSection, { className: 'custom-tiers' }, () => h('p', 'Custom tiers')),
        ],
      }),
    )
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

  it('renders a custom settings section', async () => {
    const host = await mount(() => [
      h(
        SettingsSection,
        {
          title: 'Reading preferences',
          headingId: 'reading-heading',
          description: 'Choose a text size.',
          className: 'reading-preferences',
          dataMolId: 'reading',
        },
        () => h('button', { type: 'button' }, 'Text size'),
      ),
      h(SettingsSection, { headingId: 'orphan-heading', children: h('div', 'Custom content') }),
    ])
    const cm = getClassMap()
    const section = find('section[data-mol-id="reading"]')
    const heading = section.querySelector('h3')
    expect(heading?.getAttribute('id')).toBe('reading-heading')
    expect(section.getAttribute('aria-labelledby')).toBe('reading-heading')
    expect(section.classList.contains('reading-preferences')).toBe(true)
    expect(section.classList.contains(cm.sp('mb', 4))).toBe(false)
    expect(section.className).toBe(
      cm.cn(
        cm.borderWidth(1),
        cm.borderColor('border'),
        cm.cornerRadius('xl'),
        cm.sp('p', 4),
        'reading-preferences',
      ),
    )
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
    await mount(() =>
      h(AuthSection, {
        requirePasswordForTwoFactorSetup: false,
        requirePasswordForTwoFactor: true,
        onTwoFactorEnabled,
      }),
    )
    click('two-factor-enable')
    await vi.waitFor(() => expect(find<HTMLInputElement>('#tf-password').required).toBe(true))
    expect(find<HTMLInputElement>('#tf-password').autocomplete).toBe('current-password')
    expect(transport.post).toHaveBeenNthCalledWith(1, '/api/users/user-1/verify-two-factor', {
      action: 'setup',
    })
    await enter('#tf-token', '123456')
    submit()
    expect(transport.post).toHaveBeenCalledTimes(1)
    await enter('#tf-password', 'current password')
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
    await nextTick()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    click('two-factor-disable')
    await nextTick()
    expect(find<HTMLInputElement>('#tf-password').value).toBe('')
    await enter('#tf-token', '234567')
    await enter('#tf-password', 'current password')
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
    await mount(() =>
      h(SettingsContainer, { onClose: () => order.push('close') }, () =>
        h(LogOutDeleteSection, {
          onBeforeLogout,
          onAfterLogout: () => {
            order.push('after')
          },
        }),
      ),
    )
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
    await mount(() =>
      h(SettingsContainer, { onClose }, () =>
        h(LogOutDeleteSection, { requireTwoFactorOnDelete: true, onBeforeDelete, onAfterLogout }),
      ),
    )
    click('user-menu-delete-account')
    await nextTick()
    const code = find<HTMLInputElement>('#delete-two-factor-code')
    expect(code.required).toBe(true)
    expect(code.autocomplete).toBe('one-time-code')
    await enter('#delete-pw', 'current password')
    await enter('#delete-two-factor-code', '  ')
    submit()
    expect(onBeforeDelete).not.toHaveBeenCalled()
    await enter('#delete-two-factor-code', ' 234567 ')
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
    await nextTick()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    click('user-menu-delete-account')
    await nextTick()
    expect(find<HTMLInputElement>('#delete-two-factor-code').value).toBe('')
    cancelled.resolve()
    await vi.waitFor(() =>
      expect(find<HTMLButtonElement>('[role="dialog"] button[type="submit"]').disabled).toBe(false),
    )
    expect(transport.delete).not.toHaveBeenCalled()
    await enter('#delete-two-factor-code', ' 234567 ')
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
    await mount(() => h(NotificationsSection, { onToggle }))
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
