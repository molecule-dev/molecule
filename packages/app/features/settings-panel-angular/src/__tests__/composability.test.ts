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
import { provideAuth, provideDomPlacement } from '@molecule/app-angular'
import { createJWTAuthClient } from '@molecule/app-auth'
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

const seams = await vi.hoisted(async () => {
  const { signal } = await import('@angular/core')
  return {
    user: signal({ id: 'user-1' }),
    mode: signal('light'),
    get: vi.fn(),
    post: vi.fn(),
    delete: vi.fn(),
    patch: vi.fn(),
    logout: vi.fn(),
    navigate: vi.fn(),
    requestPermission: vi.fn(),
    register: vi.fn(),
    unregister: vi.fn(),
  }
})

vi.mock('@molecule/app-angular', async (importOriginal) => ({
  ...(await importOriginal<typeof AppAngular>()),
  useAuth: () => ({ user: seams.user, logout: seams.logout }),
  useChangePassword: () => ({ status: 'idle', error: null }),
  useDevice: () => ({ deviceInfo: { os: {}, browser: {} }, isOnline: () => true }),
  useHttpClient: () => seams,
  useRouter: () => ({ navigate: seams.navigate }),
  useTheme: () => ({ mode: seams.mode, toggleTheme: vi.fn() }),
}))

vi.mock('@molecule/app-angular/push', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  usePush: () => seams,
}))

const destroyMounted: Array<() => void> = []
let hostNumber = 0

beforeEach(() => {
  seams.get.mockImplementation(async (url: string) => {
    if (url === '/api/devices') {
      return { data: [{ id: 'd1', isCurrent: true, hasPushSubscription: false }] }
    }
    if (url === '/api/devices/push/public-key') return { data: { publicKey: 'vapid-key' } }
    return { data: {} }
  })
  seams.post.mockResolvedValue({ data: {} })
  seams.delete.mockResolvedValue({ data: {} })
  seams.patch.mockResolvedValue({ data: {} })
  seams.logout.mockResolvedValue(undefined)
  seams.requestPermission.mockResolvedValue('granted')
  seams.register.mockResolvedValue({ platform: 'web', value: '{"endpoint":"https://push.test"}' })
  seams.unregister.mockResolvedValue(undefined)
})

afterEach(() => {
  for (const destroy of destroyMounted.splice(0)) destroy()
  vi.resetAllMocks()
})

async function mount(template: string, inputs: Record<string, unknown> = {}) {
  const Host = Component({
    selector: `mol-settings-composition-host-${hostNumber++}`,
    standalone: true,
    changeDetection: ChangeDetectionStrategy.Eager,
    imports: [
      SettingsContainer,
      SettingsSection,
      AccountSection,
      AppearanceSection,
      AuthSection,
      BillingSection,
      DevicesSection,
      LogOutDeleteSection,
      NotificationsSection,
      ThisDeviceSection,
      TiersUpgradeSection,
    ],
    template,
  })(
    class SettingsHost {
      props = inputs
    },
  )
  const app = await createApplication({
    providers: [
      provideZonelessChangeDetection(),
      provideDomPlacement(),
      provideAuth(createJWTAuthClient()),
    ],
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
    await new Promise((resolve) => setTimeout(resolve, 0))
    app.tick()
  }
  await flush()
  return { host, flush }
}

function find<T extends HTMLElement>(selector: string, root: ParentNode = document): T {
  const node = root.querySelector<T>(selector)
  if (!node) throw new Error(`Missing element: ${selector}`)
  return node
}

function fill(selector: string, value: string): HTMLInputElement {
  const node = find<HTMLInputElement>(selector)
  node.value = value
  node.dispatchEvent(new Event('input', { bubbles: true }))
  return node
}

function submitDialog(): void {
  find('[role="dialog"] form').dispatchEvent(
    new Event('submit', { bubbles: true, cancelable: true }),
  )
}

function hold(): { promise: Promise<void>; release: () => void } {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

describe('settings section composition', () => {
  it('composes children and classes in every settings section', async () => {
    const { host } = await mount(`
      <div mol-settings-container className="custom-panel">
        <section mol-settings-account className="custom-account"><span data-child="account">Extra</span></section>
        <section mol-settings-appearance className="custom-appearance"><span data-child="appearance">Extra</span></section>
        <mol-auth-section className="custom-auth"><span data-child="auth">Extra</span></mol-auth-section>
        <section mol-settings-billing className="custom-billing" upgradeTo="/plans"><span data-child="billing">Extra</span></section>
        <section mol-settings-devices className="custom-devices"><span data-child="devices">Extra</span></section>
        <mol-log-out-delete-section className="custom-logout"><span data-child="logout">Extra</span></mol-log-out-delete-section>
        <section mol-settings-notifications className="custom-notifications"><span data-child="notifications">Extra</span></section>
        <section mol-settings-this-device className="custom-device"><span data-child="device">Extra</span></section>
        <mol-tiers-upgrade-section className="custom-tiers"><span data-child="tiers">Extra</span></mol-tiers-upgrade-section>
      </div>
    `)
    const cm = getClassMap()
    const panel = find('div[mol-settings-container]', host)
    expect(new Set(panel.classList)).toEqual(
      new Set(cm.cn(cm.sp('p', 6), cm.stack(4), 'custom-panel').split(' ')),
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
      const child = find(`[data-child="${name}"]`, panel)
      const root = child.closest('section')
      expect(root?.tagName).toBe('SECTION')
      expect(root?.classList.contains(`custom-${name}`)).toBe(true)
      expect(root?.lastElementChild?.textContent).toBe(child.textContent)
    }
    const account = find('section[mol-settings-account]', panel)
    expect(account.querySelector('form [data-child]')).toBeNull()
    expect(new Set(find('section.custom-logout', panel).classList)).toEqual(
      new Set(cm.cn(cm.stack(3), 'custom-logout').split(' ')),
    )
  })

  it('renders a custom settings section', async () => {
    const { host } = await mount(`
      <section mol-settings-section [title]="'Preferences'" headingId="preferences-heading"
        [description]="'Manage your choices.'" className="custom-section" dataMolId="preferences">
        <button type="button">Change preference</button>
      </section>
      <section mol-settings-section headingId="ignored-without-title"><div>Only projected content</div></section>
    `)
    const cm = getClassMap()
    const custom = find('section[data-mol-id="preferences"]', host)
    expect(new Set(custom.classList)).toEqual(
      new Set(
        cm
          .cn(
            cm.borderWidth(1),
            cm.borderColor('border'),
            cm.cornerRadius('xl'),
            cm.sp('p', 4),
            'custom-section',
          )
          .split(' '),
      ),
    )
    expect(custom.classList.contains(cm.sp('mb', 4))).toBe(false)
    expect(custom.getAttribute('aria-labelledby')).toBe('preferences-heading')
    expect(custom.querySelector('h3')?.getAttribute('id')).toBe('preferences-heading')
    expect([...custom.children].map((node) => [node.tagName, node.textContent])).toEqual([
      ['H3', 'Preferences'],
      ['P', 'Manage your choices.'],
      ['BUTTON', 'Change preference'],
    ])
    const bare = find('section[mol-settings-section]:last-child', host)
    expect(bare.getAttribute('data-mol-id')).toBeNull()
    expect(bare.getAttribute('aria-labelledby')).toBeNull()
    expect(bare.classList.contains(cm.sp('mb', 4))).toBe(false)
    expect([...bare.children].map((node) => node.tagName)).toEqual(['DIV'])
  })

  it('requires a password for two-factor changes and shows recovery codes', async () => {
    const onEnabled = vi.fn()
    const result = { twoFactorEnabled: true, recoveryCodes: ['1234-abcd', '5678-efgh'] }
    seams.post
      .mockResolvedValueOnce({ data: { QRImageUrl: 'https://example.test/totp.png' } })
      .mockResolvedValueOnce({ data: result })
    const { flush } = await mount(
      `
      <mol-auth-section
        [requirePasswordForTwoFactorSetup]="false"
        [requirePasswordForTwoFactor]="true"
        [onTwoFactorEnabled]="props['onEnabled']"
      ></mol-auth-section>
    `,
      { onEnabled },
    )

    find('[data-mol-id="two-factor-enable"]').click()
    await flush()
    expect(seams.post).toHaveBeenLastCalledWith('/api/users/user-1/verify-two-factor', {
      action: 'setup',
    })
    const password = find<HTMLInputElement>('#tf-password')
    expect(password.required).toBe(true)
    expect(password.autocomplete).toBe('current-password')
    fill('#tf-token', '123456')
    submitDialog()
    expect(seams.post).toHaveBeenCalledTimes(1)
    fill('#tf-password', 'current-password')
    submitDialog()
    await flush()
    expect(seams.post).toHaveBeenLastCalledWith('/api/users/user-1/verify-two-factor', {
      action: 'enable',
      token: '123456',
      password: 'current-password',
    })
    expect(onEnabled).toHaveBeenCalledExactlyOnceWith(result)
    expect(
      [...document.querySelectorAll('[role="dialog"] li')].map((li) => li.textContent),
    ).toEqual(result.recoveryCodes)
    expect(document.querySelector('[role="dialog"] form')).toBeNull()

    find('[data-mol-id="two-factor-recovery-done"]').click()
    await flush()
    expect(document.body.textContent).not.toContain('1234-abcd')
    find('[data-mol-id="two-factor-disable"]').click()
    await flush()
    expect(find<HTMLInputElement>('#tf-password').value).toBe('')
    fill('#tf-password', 'confirm-disable')
    fill('#tf-token', '987654')
    submitDialog()
    await flush()
    expect(seams.post).toHaveBeenLastCalledWith('/api/users/user-1/verify-two-factor', {
      action: 'disable',
      token: '987654',
      password: 'confirm-disable',
    })
    expect(onEnabled).toHaveBeenCalledTimes(1)
  })

  it('awaits the sign-out hooks in order', async () => {
    const gate = hold()
    const auth = hold()
    const before = vi
      .fn()
      .mockRejectedValueOnce(new Error('Cancelled'))
      .mockReturnValueOnce(gate.promise)
    const after = vi.fn()
    const close = vi.fn()
    seams.logout.mockReturnValueOnce(auth.promise)
    const { flush } = await mount(
      `
      <div mol-settings-container [onClose]="props['close']">
        <mol-log-out-delete-section [onBeforeLogout]="props['before']" [onAfterLogout]="props['after']"></mol-log-out-delete-section>
      </div>
    `,
      { before, after, close },
    )

    const button = find('[data-mol-id="user-menu-logout"]')
    button.click()
    await flush()
    expect(seams.logout).not.toHaveBeenCalled()
    expect(after).not.toHaveBeenCalled()
    expect(close).not.toHaveBeenCalled()
    expect(seams.navigate).not.toHaveBeenCalled()

    button.click()
    expect(before).toHaveBeenCalledTimes(2)
    expect(seams.logout).not.toHaveBeenCalled()
    gate.release()
    await flush()
    expect(seams.logout).toHaveBeenCalledTimes(1)
    expect(after).not.toHaveBeenCalled()
    auth.release()
    await flush()
    expect(after).toHaveBeenCalledTimes(1)
    expect(after.mock.invocationCallOrder[0]).toBeLessThan(close.mock.invocationCallOrder[0])
    expect(close.mock.invocationCallOrder[0]).toBeLessThan(
      seams.navigate.mock.invocationCallOrder[0],
    )
    expect(seams.navigate).toHaveBeenCalledWith('/login')
  })

  it('awaits the delete hook and sends the required two-factor code', async () => {
    const cancelled = hold()
    const gate = hold()
    const before = vi
      .fn()
      .mockRejectedValueOnce(new Error('Cancelled'))
      .mockReturnValueOnce(cancelled.promise)
      .mockReturnValueOnce(gate.promise)
    const onAfterLogout = vi.fn()
    const { flush } = await mount(
      `
      <div mol-settings-container>
        <mol-log-out-delete-section [requireTwoFactorOnDelete]="true"
          [onBeforeDelete]="props['before']" [onAfterLogout]="props['onAfterLogout']"></mol-log-out-delete-section>
      </div>
    `,
      { before, onAfterLogout },
    )

    find('[data-mol-id="user-menu-delete-account"]').click()
    await flush()
    const code = find<HTMLInputElement>('#delete-two-factor-code')
    expect(code.required).toBe(true)
    expect(code.autocomplete).toBe('one-time-code')
    fill('#delete-pw', 'account-password')
    fill('#delete-two-factor-code', '  ')
    submitDialog()
    expect(before).not.toHaveBeenCalled()
    fill('#delete-two-factor-code', ' 012345 ')
    submitDialog()
    await flush()
    expect(before).toHaveBeenCalledTimes(1)
    expect(seams.delete).not.toHaveBeenCalled()
    submitDialog()
    expect(before).toHaveBeenCalledTimes(2)
    expect(seams.delete).not.toHaveBeenCalled()
    find('[role="dialog"] button[aria-label="Close"]').click()
    await flush()
    find('[data-mol-id="user-menu-delete-account"]').click()
    await flush()
    expect(find<HTMLInputElement>('#delete-two-factor-code').value).toBe('')
    cancelled.release()
    await flush()
    expect(seams.delete).not.toHaveBeenCalled()

    fill('#delete-pw', 'account-password')
    fill('#delete-two-factor-code', ' 012345 ')
    submitDialog()
    expect(before).toHaveBeenCalledTimes(3)
    expect(seams.delete).not.toHaveBeenCalled()
    gate.release()
    await flush()
    expect(seams.delete).toHaveBeenCalledExactlyOnceWith('/api/users/user-1', {
      data: { password: 'account-password', twoFactorCode: '012345' },
    })
    expect(onAfterLogout).not.toHaveBeenCalled()
  })

  it('notifies after a successful push toggle', async () => {
    const onToggle = vi.fn()
    seams.requestPermission.mockResolvedValueOnce('denied')
    const { flush } = await mount(
      `
      <section mol-settings-notifications [onToggle]="props['onToggle']"></section>
    `,
      { onToggle },
    )
    expect(onToggle).not.toHaveBeenCalled()

    const toggle = find('[data-mol-id="settings-push-toggle"]')
    toggle.click()
    await flush()
    expect(onToggle).not.toHaveBeenCalled()
    toggle.click()
    await flush()
    expect(onToggle).toHaveBeenCalledExactlyOnceWith(true)
    toggle.click()
    await flush()
    expect(onToggle.mock.calls).toEqual([[true], [false]])
  })
})
