// @vitest-environment jsdom

import '@angular/compiler'
import '@molecule/app-framework-conformance/ui/setup'
import {
  ChangeDetectionStrategy,
  Component,
  createComponent,
  provideZonelessChangeDetection,
  type Type,
} from '@angular/core'
import { createApplication } from '@angular/platform-browser'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as AppAngular from '@molecule/app-angular'
import { provideAuth, provideDomPlacement } from '@molecule/app-angular'
import { createJWTAuthClient } from '@molecule/app-auth'

import {
  AccountSection,
  AuthSection,
  DevicesSection,
  LogOutDeleteSection,
  SettingsContainer,
  type Tier,
  TiersUpgradeSection,
  useTiersUpgrade,
} from '../index.js'
import { NotificationsSection } from '../notifications.js'

const seams = await vi.hoisted(async () => {
  const { signal } = await import('@angular/core')
  return {
    user: signal({ id: 'user-1', name: 'Ada', email: 'ada@example.test' }),
    http: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
    logout: vi.fn(),
    navigate: vi.fn(),
    enablePush: vi.fn(),
    disablePush: vi.fn(),
    changePassword: vi.fn(),
    resetPassword: vi.fn(),
  }
})

vi.mock('@molecule/app-angular', async (importOriginal) => ({
  ...(await importOriginal<typeof AppAngular>()),
  useAuth: () => ({ user: seams.user, logout: seams.logout }),
  useAuthClient: () => ({}),
  useChangePassword: () => ({
    status: 'idle',
    error: null,
    changePassword: seams.changePassword,
    reset: seams.resetPassword,
  }),
  useHttpClient: () => seams.http,
  useRouter: () => ({ navigate: seams.navigate }),
}))

vi.mock('@molecule/app-angular/push', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  usePush: () => ({}),
}))

vi.mock('@molecule/app-push', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readCurrentDevicePushEnabled: async () => false,
  enablePushOnCurrentDevice: seams.enablePush,
  disablePushOnCurrentDevice: seams.disablePush,
}))

const destroyMounted: Array<() => void> = []
let hostNumber = 0

beforeEach(() => {
  seams.http.get.mockResolvedValue({ data: {} })
  seams.http.post.mockResolvedValue({ data: {} })
  seams.http.patch.mockResolvedValue({ data: {} })
  seams.http.delete.mockResolvedValue({ data: {} })
  seams.logout.mockResolvedValue(undefined)
  seams.changePassword.mockResolvedValue(undefined)
})

afterEach(() => {
  for (const destroy of destroyMounted.splice(0)) destroy()
  document.body.innerHTML = ''
  vi.resetAllMocks()
})

async function mount(
  template: string,
  inputs: Record<string, unknown> = {},
  extraImports: Type<unknown>[] = [],
) {
  const Host = Component({
    selector: `mol-settings-extensibility-host-${hostNumber++}`,
    standalone: true,
    changeDetection: ChangeDetectionStrategy.Eager,
    imports: [
      SettingsContainer,
      AccountSection,
      AuthSection,
      DevicesSection,
      LogOutDeleteSection,
      NotificationsSection,
      TiersUpgradeSection,
      ...extraImports,
    ],
    template,
  })(
    class ExtensibilityHost {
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
    for (let i = 0; i < 3; i++) await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
    app.tick()
  }
  await flush()
  return { host, flush, ref, app }
}

function find<T extends HTMLElement>(selector: string, root: ParentNode = document): T {
  const node = root.querySelector<T>(selector)
  if (!node) throw new Error(`Missing element: ${selector}`)
  return node
}

function buttonByText(label: string, root: ParentNode = document): HTMLButtonElement {
  const found = [...root.querySelectorAll<HTMLButtonElement>('button')].find(
    (btn) => btn.textContent?.trim() === label,
  )
  if (!found) throw new Error(`Missing button: ${label}`)
  return found
}

function inputByLabel(label: string, root: ParentNode = document): HTMLInputElement {
  const labelEl = [...root.querySelectorAll<HTMLLabelElement>('label')].find(
    (el) => el.textContent?.trim() === label,
  )
  const htmlFor = labelEl?.getAttribute('for')
  if (!htmlFor) throw new Error(`Missing label: ${label}`)
  const el = root.querySelector<HTMLInputElement>(`#${CSS.escape(htmlFor)}`)
  if (!el) throw new Error(`Missing input #${htmlFor} for label "${label}"`)
  return el
}

function fill(input: HTMLInputElement, value: string): void {
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function submitForm(form: HTMLFormElement): void {
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
}

function hold(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('settings panel extensibility', () => {
  it('LogOutDeleteSection awaits onAfterLogout, supports custom onLogout and redirectTo', async () => {
    const afterGate = hold()
    const onLogout = vi.fn().mockResolvedValue(undefined)
    const onAfterLogout = vi.fn().mockReturnValue(afterGate.promise)
    const onClose = vi.fn()

    const { flush } = await mount(
      `
      <div mol-settings-container [onClose]="props['onClose']">
        <mol-log-out-delete-section
          [onLogout]="props['onLogout']"
          [onAfterLogout]="props['onAfterLogout']"
          redirectTo="/"
          [showDelete]="false"
        ></mol-log-out-delete-section>
      </div>
    `,
      { onLogout, onAfterLogout, onClose },
    )

    expect(document.querySelector('[data-mol-id="user-menu-delete-account"]')).toBeNull()
    find('[data-mol-id="user-menu-logout"]').click()
    await flush()

    expect(onAfterLogout).toHaveBeenCalledTimes(1)
    expect(onLogout).toHaveBeenCalledTimes(1)
    expect(seams.logout).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(seams.navigate).not.toHaveBeenCalled()

    afterGate.resolve()
    await flush()
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(seams.navigate).toHaveBeenCalledWith('/')
  })

  it('LogOutDeleteSection enforces typed confirmation, deletePasswordField, and custom onDelete', async () => {
    const onDelete = vi.fn().mockResolvedValue(undefined)
    const onAfterDelete = vi.fn().mockResolvedValue(undefined)
    const onClose = vi.fn()
    const normalize = (v: string) => v.trim().toLowerCase()

    const firstMount = await mount(
      `
      <div mol-settings-container [onClose]="props['onClose']">
        <mol-log-out-delete-section
          confirmText="alice"
          [confirmNormalizer]="props['normalize']"
          deletePasswordField="currentPassword"
          [requireTwoFactorOnDelete]="true"
          redirectTo="/"
        ></mol-log-out-delete-section>
      </div>
    `,
      { onClose, normalize },
    )

    find('[data-mol-id="user-menu-delete-account"]').click()
    await firstMount.flush()
    const dialog = find('[role="dialog"]')
    const confirmInput = inputByLabel('Type alice to confirm', dialog)
    const passwordInput = inputByLabel('Password', dialog)
    const codeInput = inputByLabel('Authentication code', dialog)
    const form = passwordInput.closest('form') as HTMLFormElement

    fill(confirmInput, 'bob')
    fill(passwordInput, 'secret-pw')
    fill(codeInput, '123456')
    submitForm(form)
    await firstMount.flush()

    expect(dialog.querySelector('[role="alert"]')).toBeTruthy()
    expect(seams.http.delete).not.toHaveBeenCalled()

    fill(confirmInput, '  ALICE ')
    submitForm(form)
    await firstMount.flush()

    expect(seams.http.delete).toHaveBeenCalledExactlyOnceWith('/api/users/user-1', {
      data: { currentPassword: 'secret-pw', twoFactorCode: '123456' },
    })
    expect(seams.navigate).toHaveBeenCalledWith('/')

    for (const destroy of destroyMounted.splice(0)) destroy()
    vi.clearAllMocks()

    const secondMount = await mount(
      `
      <div mol-settings-container [onClose]="props['onClose']">
        <mol-log-out-delete-section
          confirmText="alice"
          [onDelete]="props['onDelete']"
          [onAfterDelete]="props['onAfterDelete']"
          redirectTo="/"
        ></mol-log-out-delete-section>
      </div>
    `,
      { onClose, onDelete, onAfterDelete },
    )

    find('[data-mol-id="user-menu-delete-account"]').click()
    await secondMount.flush()
    const d2 = find('[role="dialog"]')
    fill(inputByLabel('Type alice to confirm', d2), 'alice')
    const pw2 = inputByLabel('Password', d2)
    fill(pw2, 'pw-2')
    submitForm(pw2.closest('form') as HTMLFormElement)
    await secondMount.flush()

    expect(onDelete).toHaveBeenCalledExactlyOnceWith({
      userId: 'user-1',
      password: 'pw-2',
      confirmation: 'alice',
    })
    expect(seams.http.delete).not.toHaveBeenCalled()
    expect(onAfterDelete).toHaveBeenCalledTimes(1)
  })

  it('AuthSection blocks closing recovery codes until acknowledged and supports password-gated setup + 2FA password change', async () => {
    const onChangePassword = vi.fn().mockResolvedValue(undefined)
    seams.http.post
      .mockResolvedValueOnce({ data: { secret: 'SECRET-KEY' } })
      .mockResolvedValueOnce({ data: { recoveryCodes: ['REC-1', 'REC-2'] } })

    const { flush } = await mount(
      `
      <mol-auth-section
        [requirePasswordForTwoFactorSetup]="true"
        [requireRecoveryAck]="true"
        requireTwoFactorOnPasswordChange="when-enabled"
        [onChangePassword]="props['onChangePassword']"
      ></mol-auth-section>
    `,
      { onChangePassword },
    )

    find('[data-mol-id="two-factor-enable"]').click()
    await flush()
    const setupDialog = find('[role="dialog"]')
    const setupPw = inputByLabel('Current password', setupDialog)
    fill(setupPw, 'my-pass')
    submitForm(setupPw.closest('form') as HTMLFormElement)
    await flush()

    expect(seams.http.post).toHaveBeenCalledWith('/api/users/user-1/verify-two-factor', {
      action: 'setup',
      password: 'my-pass',
    })

    const tokenInput = inputByLabel('Authentication code', setupDialog)
    fill(tokenInput, '123456')
    submitForm(tokenInput.closest('form') as HTMLFormElement)
    await flush()

    expect(setupDialog.textContent).toContain('REC-1')
    // Cannot close via Done or modal Close button before acknowledging.
    buttonByText('Done', setupDialog).click()
    await flush()
    expect(setupDialog.querySelector('[role="alert"]')).toBeTruthy()
    expect(setupDialog.textContent).toContain('REC-1')

    find('button[aria-label="Close"]', setupDialog).click()
    await flush()
    expect(setupDialog.textContent).toContain('REC-1')

    // Check acknowledgment checkbox -> now Done closes cleanly.
    const ackCheckbox = find<HTMLInputElement>('input[type="checkbox"]', setupDialog)
    ackCheckbox.click()
    await flush()
    buttonByText('Done', setupDialog).click()
    await flush()
    expect(document.querySelector('[role="dialog"]')).toBeNull()

    // Now 2FA is enabled, so Change Password requires a 2FA code.
    buttonByText('Change password').click()
    await flush()
    const pwDialog = find('[role="dialog"]')
    fill(inputByLabel('Current Password', pwDialog), 'old-pw')
    const newPw = inputByLabel('New Password', pwDialog)
    fill(newPw, 'new-pw-1234')
    fill(inputByLabel('Authentication code', pwDialog), '654321')
    submitForm(newPw.closest('form') as HTMLFormElement)
    await flush()

    expect(onChangePassword).toHaveBeenCalledExactlyOnceWith({
      currentPassword: 'old-pw',
      newPassword: 'new-pw-1234',
      twoFactorCode: '654321',
    })
    expect(seams.changePassword).not.toHaveBeenCalled()
  })

  it('AuthSection sends 2FA password changes to PATCH /api/users/:id/password when onChangePassword is omitted', async () => {
    seams.http.patch.mockResolvedValue({ data: { success: true } })

    const { flush } = await mount(
      `
      <mol-auth-section
        [twoFactorEnabled]="true"
        requireTwoFactorOnPasswordChange="when-enabled"
      ></mol-auth-section>
      `,
    )

    buttonByText('Change password').click()
    await flush()
    const pwDialog = find('[role="dialog"]')
    fill(inputByLabel('Current Password', pwDialog), 'old-pw')
    const newPw = inputByLabel('New Password', pwDialog)
    fill(newPw, 'new-pw-1234')
    fill(inputByLabel('Authentication code', pwDialog), '654321')
    submitForm(newPw.closest('form') as HTMLFormElement)
    await flush()

    expect(seams.http.patch).toHaveBeenCalledExactlyOnceWith('/api/users/user-1/password', {
      currentPassword: 'old-pw',
      newPassword: 'new-pw-1234',
      twoFactorCode: '654321',
    })
    expect(seams.http.post).not.toHaveBeenCalled()
  })

  it('AccountSection supports configurable fields with built-in sensitive-field re-auth modal and custom onReauth', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined)
    const fields = [
      { name: 'firstName', label: 'First name' },
      { name: 'lastName', label: 'Last name' },
      { name: 'backupEmail', label: 'Backup email', type: 'email' as const, sensitive: true },
    ]
    const initialValues = {
      firstName: 'Ada',
      lastName: 'Lovelace',
      backupEmail: 'old@example.test',
    }

    const { flush } = await mount(
      `
      <section
        mol-settings-account
        [fields]="props['fields']"
        [initialValues]="props['initialValues']"
        [onSave]="props['onSave']"
        [reauthTwoFactor]="true"
      >
        <div data-testid="phone-row">Phone verification</div>
      </section>
    `,
      { fields, initialValues, onSave },
    )

    expect(find('[data-testid="phone-row"]')).toBeTruthy()
    fill(inputByLabel('First name'), 'Augusta')
    await flush()
    buttonByText('Save').click()
    await flush()

    // Non-sensitive edit saves immediately without re-auth modal.
    expect(onSave).toHaveBeenCalledExactlyOnceWith({
      firstName: 'Augusta',
      lastName: 'Lovelace',
      backupEmail: 'old@example.test',
    })

    // Sensitive edit opens built-in Confirm Identity modal with password + 2FA.
    fill(inputByLabel('Backup email'), 'new@example.test')
    await flush()
    find('[data-mol-id="account-save"]').click()
    await flush()

    const reauthDialog = find('[role="dialog"]')
    const reauthPw = inputByLabel('Current password', reauthDialog)
    fill(reauthPw, 'pw-reauth')
    fill(inputByLabel('Authentication code', reauthDialog), '112233')
    submitForm(reauthPw.closest('form') as HTMLFormElement)
    await flush()

    expect(onSave).toHaveBeenNthCalledWith(2, {
      firstName: 'Augusta',
      lastName: 'Lovelace',
      backupEmail: 'new@example.test',
      currentPassword: 'pw-reauth',
      twoFactorCode: '112233',
    })
    expect(document.querySelector('[role="dialog"]')).toBeNull()

    // Custom onReauth hook returning credentials merges into onSave without opening modal.
    for (const destroy of destroyMounted.splice(0)) destroy()
    onSave.mockClear()
    const onReauth = vi.fn().mockResolvedValue({ reauthToken: 'tok-9' })
    const customMount = await mount(
      `
      <section
        mol-settings-account
        [fields]="props['fields']"
        [initialValues]="props['initialValues']"
        [onSave]="props['onSave']"
        [onReauth]="props['onReauth']"
      ></section>
    `,
      { fields, initialValues, onSave, onReauth },
    )
    fill(inputByLabel('Backup email'), 'custom@example.test')
    await customMount.flush()
    find('[data-mol-id="account-save"]').click()
    await customMount.flush()

    expect(onReauth).toHaveBeenCalledExactlyOnceWith(['backupEmail'], {
      firstName: 'Ada',
      lastName: 'Lovelace',
      backupEmail: 'custom@example.test',
    })
    expect(onSave).toHaveBeenCalledExactlyOnceWith({
      firstName: 'Ada',
      lastName: 'Lovelace',
      backupEmail: 'custom@example.test',
      reauthToken: 'tok-9',
    })
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it('NotificationsSection supports onEnable, onDisable, and loadEnabled overrides', async () => {
    const loadEnabled = vi.fn().mockResolvedValue(false)
    const onEnable = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, reason: 'permission-denied' })
      .mockResolvedValueOnce(true)
    const onDisable = vi.fn().mockResolvedValue(true)
    const onToggle = vi.fn()

    const { flush } = await mount(
      `
      <section
        mol-settings-notifications
        [loadEnabled]="props['loadEnabled']"
        [onEnable]="props['onEnable']"
        [onDisable]="props['onDisable']"
        [onToggle]="props['onToggle']"
      ></section>
    `,
      { loadEnabled, onEnable, onDisable, onToggle },
    )

    const toggle = find('[role="switch"][aria-label="Push notifications"]')
    toggle.click()
    await flush()
    expect(document.querySelector('[role="alert"]')).toBeTruthy()
    expect(seams.enablePush).not.toHaveBeenCalled()
    expect(onToggle).not.toHaveBeenCalled()

    toggle.click()
    await flush()
    expect(onToggle).toHaveBeenNthCalledWith(1, true)
    expect(toggle.getAttribute('aria-checked')).toBe('true')

    toggle.click()
    await flush()
    expect(onToggle).toHaveBeenNthCalledWith(2, false)
    expect(onDisable).toHaveBeenCalledTimes(1)
    expect(seams.disablePush).not.toHaveBeenCalled()
  })

  it('DevicesSection supports built-in rename, keepRevokedVisible, showCount, showLastSeen, and custom handlers', async () => {
    const onRename = vi.fn().mockResolvedValue(undefined)
    const onRevoke = vi.fn().mockResolvedValue(undefined)
    seams.http.get.mockResolvedValue({
      data: [
        { id: 'd1', name: 'Phone', platform: 'ios', isCurrent: true, lastSeen: '2m ago' },
        { id: 'd2', name: 'Laptop', platform: 'linux', lastSeen: '3d ago' },
      ],
    })

    const { flush } = await mount(
      `
      <section
        mol-settings-devices
        [allowRename]="true"
        [onRename]="props['onRename']"
        [onRevoke]="props['onRevoke']"
        [keepRevokedVisible]="true"
        [showCount]="true"
        [showLastSeen]="true"
        headingId="devices-heading"
      ></section>
    `,
      { onRename, onRevoke },
    )

    expect(document.body.textContent).toContain('Laptop')
    expect(find('[data-mol-id="device-count"]').textContent?.trim()).toBe('2')
    expect(document.body.textContent).toContain('3d ago')
    expect(find('h3').getAttribute('id')).toBe('devices-heading')
    expect(find('section[mol-settings-devices]').getAttribute('aria-labelledby')).toBe(
      'devices-heading',
    )

    const renameButtons = [
      ...document.querySelectorAll<HTMLButtonElement>('[data-mol-id="device-rename"]'),
    ]
    renameButtons[0].click()
    await flush()
    const dialog = find('[role="dialog"]')
    const nameInput = inputByLabel('Device name', dialog)
    fill(nameInput, 'Work Phone')
    submitForm(nameInput.closest('form') as HTMLFormElement)
    await flush()

    expect(onRename).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: 'd1' }),
      'Work Phone',
    )
    expect(document.body.textContent).toContain('Work Phone')

    // Revoke Laptop -> stays listed as "Device Revoked".
    find('[data-mol-id="device-revoke"]').click()
    await flush()
    find('[data-mol-id="device-revoke-confirm"]').click()
    await flush()

    expect(onRevoke).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'd2' }))
    expect(find('[data-mol-id="device-revoked"]').textContent?.trim()).toBe('Device Revoked')
  })

  it('TiersUpgradeSection supports cards layout and composable custom children via useTiersUpgrade', async () => {
    const onSelectTier = vi.fn().mockResolvedValue(undefined)
    const onCancel = vi.fn().mockResolvedValue(undefined)
    const tiers: Tier[] = [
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

    const cardsMount = await mount(
      `
      <mol-tiers-upgrade-section
        layout="cards"
        [tiers]="props['tiers']"
        currentPlanKey="pro"
        currentPlanName="Pro"
        [isFree]="false"
        [autoRenews]="false"
        [onSelectTier]="props['onSelectTier']"
        [onCancel]="props['onCancel']"
      ></mol-tiers-upgrade-section>
    `,
      { tiers, onSelectTier, onCancel },
    )

    expect(find('[data-mol-id="tier-current"]').textContent?.trim()).toBe('Current')
    expect(document.body.textContent).toContain('Unlimited sends')
    expect(document.body.textContent).toContain('Expires Dec 31')

    buttonByText('Downgrade').click()
    await cardsMount.flush()
    expect(onCancel).toHaveBeenCalledTimes(1)

    buttonByText('Renew').click()
    await cardsMount.flush()
    expect(onSelectTier).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ planKey: 'pro' }),
      expect.objectContaining({ stripePriceId: 'price_pro' }),
    )

    expect(buttonByText('Unavailable').hasAttribute('disabled')).toBe(true)

    for (const destroy of destroyMounted.splice(0)) destroy()

    // Custom composable layout reading useTiersUpgrade() from projected children (zero TemplateRef/render* props).
    const CustomCardList = Component({
      selector: 'mol-custom-card-list',
      standalone: true,
      changeDetection: ChangeDetectionStrategy.Eager,
      template: `
        <div>
          <span data-testid="ctx-plan">{{ billing.planKey }}</span>
          @for (tier of billing.tiers; track tier.planKey) {
            <button type="button" (click)="select(tier)">Custom {{ tier.name }}</button>
          }
        </div>
      `,
    })(
      class CustomCardList {
        readonly billing = useTiersUpgrade()

        select(tier: Tier): void {
          void this.billing.startCheckout(tier.prices[0]?.stripePriceId ?? '', tier, tier.prices[0])
        }
      },
    ) as Type<unknown>

    const customMount = await mount(
      `
      <mol-tiers-upgrade-section
        layout="custom"
        [tiers]="props['tiers']"
        currentPlanKey="pro"
        [onSelectTier]="props['onSelectTier']"
      >
        <mol-custom-card-list></mol-custom-card-list>
      </mol-tiers-upgrade-section>
    `,
      { tiers, onSelectTier },
      [CustomCardList],
    )

    expect(find('[data-testid="ctx-plan"]').textContent?.trim()).toBe('pro')
    buttonByText('Custom Pro').click()
    await customMount.flush()
    expect(onSelectTier).toHaveBeenCalledTimes(2)

    // useTiersUpgrade throws when read outside <mol-tiers-upgrade-section>.
    for (const destroy of destroyMounted.splice(0)) destroy()
    let readError: Error | null = null
    const OrphanReader = Component({
      selector: 'mol-orphan-tiers-reader',
      standalone: true,
      changeDetection: ChangeDetectionStrategy.Eager,
      template: '',
    })(
      class OrphanReader {
        readonly billing = useTiersUpgrade()
        constructor() {
          try {
            void this.billing.planKey
          } catch (err) {
            readError = err as Error
          }
        }
      },
    ) as Type<unknown>
    await mount('<mol-orphan-tiers-reader></mol-orphan-tiers-reader>', {}, [OrphanReader])
    expect(readError?.message).toBe('useTiersUpgrade must be used inside <TiersUpgradeSection>')
  })

  it('supports controlled inputs, hideWhenUnsupported, custom 2FA handlers, and inline device revoke errors', async () => {
    // NotificationsSection: controlled enabled + hideWhenUnsupported when browser lacks push APIs.
    const hideMount = await mount(
      `
      <section
        mol-settings-notifications
        [enabled]="true"
        [hideWhenUnsupported]="true"
      ></section>
    `,
    )
    expect(hideMount.host.querySelector('section[mol-settings-notifications]')).toBeNull()
    expect(seams.http.get).not.toHaveBeenCalled()

    for (const destroy of destroyMounted.splice(0)) destroy()

    // AuthSection: controlled twoFactorEnabled skips GET /api/users/me + custom 2FA handlers.
    const onTwoFactorSetup = vi.fn().mockResolvedValue({ secret: 'CUSTOM-SECRET' })
    const onTwoFactorEnable = vi.fn().mockResolvedValue({ recoveryCodes: ['CODE-A'] })
    const onTwoFactorDisable = vi.fn().mockResolvedValue(undefined)
    const authMount = await mount(
      `
      <mol-auth-section
        [twoFactorEnabled]="false"
        [onTwoFactorSetup]="props['onTwoFactorSetup']"
        [onTwoFactorEnable]="props['onTwoFactorEnable']"
        [onTwoFactorDisable]="props['onTwoFactorDisable']"
      ></mol-auth-section>
    `,
      { onTwoFactorSetup, onTwoFactorEnable, onTwoFactorDisable },
    )
    expect(seams.http.get).not.toHaveBeenCalled()
    find('[data-mol-id="two-factor-enable"]').click()
    await authMount.flush()
    expect(onTwoFactorSetup).toHaveBeenCalledExactlyOnceWith({})
    const dialog = find('[role="dialog"]')
    const codeInput = inputByLabel('Authentication code', dialog)
    fill(codeInput, '123456')
    submitForm(codeInput.closest('form') as HTMLFormElement)
    await authMount.flush()
    expect(onTwoFactorEnable).toHaveBeenCalledExactlyOnceWith({ token: '123456' })
    expect(dialog.textContent).toContain('CODE-A')

    for (const destroy of destroyMounted.splice(0)) destroy()

    // DevicesSection: controlled devices skips GET /api/devices + surfaces inline revoke error.
    const onRevokeFail = vi.fn().mockRejectedValue(new Error('Revoke rejected'))
    const controlledDevices = [{ id: 'd9', name: 'Tablet', platform: 'ipad' }]
    const devMount = await mount(
      `
      <section
        mol-settings-devices
        [devices]="props['devices']"
        [onRevoke]="props['onRevoke']"
      ></section>
    `,
      { devices: controlledDevices, onRevoke: onRevokeFail },
    )
    expect(seams.http.get).not.toHaveBeenCalled()
    find('[data-mol-id="device-revoke"]').click()
    await devMount.flush()
    find('[data-mol-id="device-revoke-confirm"]').click()
    await devMount.flush()
    expect(find('[role="alert"]').textContent?.trim()).toBe('Could not revoke device.')
  })
})
