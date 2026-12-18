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
  AppearanceSection,
  AuthSection,
  BillingSection,
  DevicesSection,
  LogOutDeleteSection,
  SettingsContainer,
  ThisDeviceSection,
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
  useDevice: () => ({ deviceInfo: { os: {}, browser: {} }, isOnline: () => true }),
  useTheme: () => ({ mode: () => 'light', toggleTheme: vi.fn() }),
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
      AppearanceSection,
      AuthSection,
      BillingSection,
      DevicesSection,
      LogOutDeleteSection,
      NotificationsSection,
      ThisDeviceSection,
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
    expect(find('[data-mol-id="device-count"]').textContent?.trim()).toBe('2 devices')
    expect(document.body.textContent).toContain('3d ago')
    expect(find('h3').getAttribute('id')).toBe('devices-heading')
    expect(find('section[mol-settings-devices]').getAttribute('aria-labelledby')).toBe(
      'devices-heading',
    )
    expect(document.querySelector('[data-mol-id="device"][data-device-id="d1"]')).toBeTruthy()
    expect(document.querySelector('[data-mol-id="device"][data-device-id="d2"]')).toBeTruthy()

    find<HTMLButtonElement>('button[aria-label="Rename Phone"]').click()
    await flush()
    const dialog = find('[role="dialog"]')
    const nameInput = inputByLabel('Device name', dialog)
    fill(nameInput, '   ')
    submitForm(nameInput.closest('form') as HTMLFormElement)
    await flush()
    expect(dialog.textContent).toContain('Device name is required.')
    expect(onRename).not.toHaveBeenCalled()

    fill(nameInput, 'Work Phone')
    submitForm(nameInput.closest('form') as HTMLFormElement)
    await flush()

    expect(onRename).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: 'd1' }),
      'Work Phone',
    )
    expect(document.body.textContent).toContain('Work Phone')

    // Revoke Laptop -> stays listed as "Device Revoked".
    find<HTMLButtonElement>('button[aria-label="Revoke Laptop"]').click()
    await flush()
    find<HTMLButtonElement>('button[aria-label="Confirm revoke Laptop"]').click()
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
    const readErrors: Error[] = []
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
            readErrors.push(err as Error)
          }
        }
      },
    ) as Type<unknown>
    await mount('<mol-orphan-tiers-reader></mol-orphan-tiers-reader>', {}, [OrphanReader])
    expect(readErrors[0]?.message).toBe('useTiersUpgrade must be used inside <TiersUpgradeSection>')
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
        [requirePasswordForTwoFactorSetup]="false"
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

  it('AuthSection renders local QR SVG + otpauth link from keyUrl, splits enable/disable password flags, enforces minPasswordLength, and auto-submits 6-digit codes', async () => {
    const onTwoFactorSetup = vi.fn().mockResolvedValue({
      keyUrl: 'otpauth://totp/App:user@example.com?secret=JBSWY3DPEHPK3PXP&issuer=App',
      secret: 'JBSWY3DPEHPK3PXP',
    })
    const onTwoFactorEnable = vi.fn().mockResolvedValue({})
    const onTwoFactorDisable = vi.fn().mockResolvedValue(undefined)
    const onChangePassword = vi.fn().mockResolvedValue(undefined)

    const firstMount = await mount(
      `
      <mol-auth-section
        dataMolId="custom-auth-section"
        [twoFactorEnabled]="false"
        [requirePasswordForTwoFactorSetup]="true"
        [requirePasswordForTwoFactorEnable]="false"
        [requirePasswordForTwoFactorDisable]="true"
        [autoSubmitTwoFactorCode]="true"
        [minPasswordLength]="8"
        [onChangePassword]="props['onChangePassword']"
        [onTwoFactorSetup]="props['onTwoFactorSetup']"
        [onTwoFactorEnable]="props['onTwoFactorEnable']"
        [onTwoFactorDisable]="props['onTwoFactorDisable']"
      ></mol-auth-section>
    `,
      { onChangePassword, onTwoFactorSetup, onTwoFactorEnable, onTwoFactorDisable },
    )

    expect(document.querySelector('[data-mol-id="custom-auth-section"]')).toBeTruthy()

    // Inline noValidate validation + minPasswordLength in Change Password modal.
    buttonByText('Change password').click()
    await firstMount.flush()
    let dialog = find('[role="dialog"]')
    submitForm(find<HTMLFormElement>('form', dialog))
    await firstMount.flush()
    expect(dialog.textContent).toContain('Enter your current password.')
    fill(inputByLabel('Current Password', dialog), 'old-pass')
    fill(inputByLabel('New Password', dialog), 'short')
    submitForm(find<HTMLFormElement>('form', dialog))
    await firstMount.flush()
    expect(dialog.textContent).toContain('Password must be at least 8 characters.')
    expect(onChangePassword).not.toHaveBeenCalled()
    find('button[aria-label="Close"]', dialog).click()
    await firstMount.flush()

    // Enable 2FA: password asked on setup, NOT repeated on enable verify step; QR rendered locally from keyUrl with otpauth:// link; 6-digit code auto-submits.
    buttonByText('Enable').click()
    await firstMount.flush()
    dialog = find('[role="dialog"]')
    submitForm(find<HTMLFormElement>('form', dialog))
    await firstMount.flush()
    expect(dialog.textContent).toContain('Enter your current password.')

    fill(inputByLabel('Current password', dialog), 'pw-once')
    submitForm(find<HTMLFormElement>('form', dialog))
    await firstMount.flush()
    expect(onTwoFactorSetup).toHaveBeenCalledExactlyOnceWith({ password: 'pw-once' })

    const qrLink = find<HTMLAnchorElement>('[aria-label="Open in authenticator app"]', dialog)
    expect(qrLink.getAttribute('href')).toBe(
      'otpauth://totp/App:user@example.com?secret=JBSWY3DPEHPK3PXP&issuer=App',
    )
    const qrImg = qrLink.querySelector('img')
    expect(qrImg?.getAttribute('src')).toMatch(/^data:image\/svg\+xml;charset=utf-8,/)
    // Password field is NOT shown again because requirePasswordForTwoFactorEnable is false.
    expect(dialog.querySelector('#tf-password')).toBeNull()

    // Auto-submit on 6-digit code.
    fill(inputByLabel('Authentication code', dialog), '654321')
    await firstMount.flush()
    expect(onTwoFactorEnable).toHaveBeenCalledExactlyOnceWith({ token: '654321' })

    // Disable 2FA: STILL requires password because requirePasswordForTwoFactorDisable is true.
    for (const destroy of destroyMounted.splice(0)) destroy()
    const disableMount = await mount(
      `
      <mol-auth-section
        dataMolId="custom-auth-section"
        [twoFactorEnabled]="true"
        [requirePasswordForTwoFactorSetup]="true"
        [requirePasswordForTwoFactorEnable]="false"
        [requirePasswordForTwoFactorDisable]="true"
        [onTwoFactorDisable]="props['onTwoFactorDisable']"
      ></mol-auth-section>
    `,
      { onTwoFactorDisable },
    )
    buttonByText('Disable').click()
    await disableMount.flush()
    dialog = find('[role="dialog"]')
    expect(inputByLabel('Current password', dialog)).toBeTruthy()
    fill(inputByLabel('Authentication code', dialog), '123456')
    submitForm(find<HTMLFormElement>('form', dialog))
    await disableMount.flush()
    expect(dialog.textContent).toContain('Enter your current password.')
    expect(onTwoFactorDisable).not.toHaveBeenCalled()
  })

  it('TiersUpgradeSection supports excluded features, price/status data-mol-ids, unavailable current non-auto-renewing plan, transient doneLabel, and dataMolId', async () => {
    const onSelectTier = vi.fn().mockResolvedValue(undefined)
    const onCancel = vi.fn().mockResolvedValue(undefined)
    const tiers: Tier[] = [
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

    const { flush } = await mount(
      `
      <mol-tiers-upgrade-section
        dataMolId="custom-billing-section"
        layout="cards"
        [tiers]="props['tiers']"
        currentPlanKey="monthly"
        currentPlanName="Monthly"
        [isFree]="false"
        [autoRenews]="false"
        [onSelectTier]="props['onSelectTier']"
        [onCancel]="props['onCancel']"
      ></mol-tiers-upgrade-section>
    `,
      { tiers, onSelectTier, onCancel },
    )

    expect(document.querySelector('[data-mol-id="custom-billing-section"]')).toBeTruthy()
    expect(document.querySelector('[data-mol-id="tier-price-monthly"]')?.textContent?.trim()).toBe(
      '$5/mo',
    )
    expect(document.querySelector('[data-mol-id="tier-status-monthly"]')?.textContent?.trim()).toBe(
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
    expect(monthlyBtn?.textContent?.trim()).toBe('Unavailable')

    // Purchase shows transient doneLabel ("Purchased!").
    buttonByText('Purchase').click()
    await flush()
    expect(onSelectTier).toHaveBeenCalledTimes(1)
    expect(buttonByText('Purchased!').disabled).toBe(true)

    // Downgrade shows transient doneLabel ("Downgraded!").
    buttonByText('Downgrade').click()
    await flush()
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(buttonByText('Downgraded!').disabled).toBe(true)

    // Returning false from onSelectTier skips transient doneLabel; cancelDoneLabel provides fallback.
    for (const destroy of destroyMounted.splice(0)) destroy()
    const onSelectFalse = vi.fn().mockResolvedValue(false)
    const onCancelFallback = vi.fn().mockResolvedValue(undefined)
    const fallbackTiers: Tier[] = [
      { planKey: 'free', name: 'Free', prices: [] },
      {
        planKey: 'yearly',
        name: 'Yearly',
        prices: [{ stripePriceId: 'price_yr', interval: 'year', priceLabel: '$50/yr' }],
        actionLabel: 'Purchase',
        doneLabel: 'Purchased!',
      },
    ]
    const secondMount = await mount(
      `
      <mol-tiers-upgrade-section
        layout="cards"
        [tiers]="props['tiers']"
        currentPlanKey="monthly"
        currentPlanName="Monthly"
        [isFree]="false"
        [onSelectTier]="props['onSelectFalse']"
        [onCancel]="props['onCancelFallback']"
        cancelDoneLabel="Cancelled!"
      ></mol-tiers-upgrade-section>
    `,
      { tiers: fallbackTiers, onSelectFalse, onCancelFallback },
    )
    buttonByText('Purchase').click()
    await secondMount.flush()
    expect(onSelectFalse).toHaveBeenCalledTimes(1)
    expect(buttonByText('Purchase')).toBeTruthy()
    buttonByText('Downgrade').click()
    await secondMount.flush()
    expect(onCancelFallback).toHaveBeenCalledTimes(1)
    expect(buttonByText('Cancelled!').disabled).toBe(true)
  })

  it('TiersUpgradeSection summary and custom layouts render plan modal with renew, switch, features, statusNote, actionLabel, and unavailable states', async () => {
    const onSelectTier = vi.fn().mockResolvedValue(undefined)
    const tiers: Tier[] = [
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

    const summaryMount = await mount(
      `
      <mol-tiers-upgrade-section
        layout="summary"
        [tiers]="props['tiers']"
        currentPlanKey="monthly"
        currentPlanName="Monthly"
        [isFree]="false"
        [autoRenews]="false"
        [onSelectTier]="props['onSelectTier']"
      ></mol-tiers-upgrade-section>
    `,
      { tiers, onSelectTier },
    )

    // Summary row shows current tier statusNote AND Change plan, hiding Cancel because autoRenews is false.
    expect(document.querySelector('[data-mol-id="tier-status-monthly"]')?.textContent?.trim()).toBe(
      'Expires Jan 1',
    )
    expect(document.querySelector('[data-mol-id="billing-cancel-subscription"]')).toBeNull()
    buttonByText('Change plan').click()
    await summaryMount.flush()

    const dialog = find('[role="dialog"]')
    expect(dialog.textContent).toContain('Save 20% billed annually')
    expect(dialog.querySelector('[aria-label="Not included: Priority support"]')).toBeTruthy()
    expect(buttonByText('Renew', dialog)).toBeTruthy()
    expect(buttonByText('Switch to Yearly', dialog)).toBeTruthy()

    buttonByText('Switch to Yearly', dialog).click()
    await summaryMount.flush()
    expect(onSelectTier).toHaveBeenCalledWith(
      expect.objectContaining({ planKey: 'yearly' }),
      expect.objectContaining({ stripePriceId: 'price_yr' }),
    )

    // Custom layout can open the modal via useTiersUpgrade().openUpgradeModal().
    for (const destroy of destroyMounted.splice(0)) destroy()
    const CustomOpener = Component({
      selector: 'mol-custom-plan-opener',
      standalone: true,
      changeDetection: ChangeDetectionStrategy.Eager,
      template: `<button type="button" (click)="billing.openUpgradeModal()">Open plans</button>`,
    })(
      class CustomOpener {
        readonly billing = useTiersUpgrade()
      },
    ) as Type<unknown>

    const customMount = await mount(
      `
      <mol-tiers-upgrade-section
        layout="custom"
        [tiers]="props['tiers']"
        currentPlanKey="free"
        currentPlanName="Free"
        [isFree]="true"
        [onSelectTier]="props['onSelectTier']"
      >
        <mol-custom-plan-opener></mol-custom-plan-opener>
      </mol-tiers-upgrade-section>
    `,
      { tiers, onSelectTier },
      [CustomOpener],
    )

    buttonByText('Open plans').click()
    await customMount.flush()
    const customDialog = find('[role="dialog"]')
    expect(customDialog).toBeTruthy()
    expect(buttonByText('Switch to Yearly', customDialog)).toBeTruthy()

    // Dev setup with only unavailable paid tiers shows disabled Unavailable button in summary.
    for (const destroy of destroyMounted.splice(0)) destroy()
    const unavailableTiers: Tier[] = [
      {
        planKey: 'pro',
        name: 'Pro',
        prices: [{ interval: 'month', priceLabel: '$9' }],
        unavailable: true,
      },
    ]
    await mount(
      `
      <mol-tiers-upgrade-section
        layout="summary"
        [tiers]="props['tiers']"
        currentPlanKey="free"
        currentPlanName="Free"
        [isFree]="true"
      ></mol-tiers-upgrade-section>
    `,
      { tiers: unavailableTiers },
    )
    const unavail = document.querySelector<HTMLButtonElement>('[data-mol-id="billing-unavailable"]')
    expect(unavail?.disabled).toBe(true)

    // Non-auto-renewing paid summary with only unavailable tier shows disabled Unavailable and hides Cancel.
    for (const destroy of destroyMounted.splice(0)) destroy()
    await mount(
      `
      <mol-tiers-upgrade-section
        layout="summary"
        [tiers]="props['tiers']"
        currentPlanKey="pro"
        currentPlanName="Pro"
        [isFree]="false"
        [autoRenews]="false"
      ></mol-tiers-upgrade-section>
    `,
      { tiers: unavailableTiers },
    )
    const paidUnavail = document.querySelector<HTMLButtonElement>(
      '[data-mol-id="billing-unavailable"]',
    )
    expect(paidUnavail?.disabled).toBe(true)
    expect(document.querySelector('[data-mol-id="billing-cancel-subscription"]')).toBeNull()

    // Auto-renewing paid summary shows BOTH Change plan and Cancel.
    for (const destroy of destroyMounted.splice(0)) destroy()
    await mount(
      `
      <mol-tiers-upgrade-section
        layout="summary"
        [tiers]="props['tiers']"
        currentPlanKey="monthly"
        currentPlanName="Monthly"
        [isFree]="false"
        [autoRenews]="true"
        [onSelectTier]="props['onSelectTier']"
      ></mol-tiers-upgrade-section>
    `,
      { tiers, onSelectTier },
    )
    expect(buttonByText('Change plan')).toBeTruthy()
    expect(buttonByText('Cancel')).toBeTruthy()
  })

  it('AuthSection defaults password re-auth on setup/disable, always shows recovery Copy/Download, and supports regenerate', async () => {
    const onTwoFactorRegenerated = vi.fn()
    seams.http.post
      .mockResolvedValueOnce({ data: { secret: 'DEF-SEC' } })
      .mockResolvedValueOnce({ data: { twoFactorEnabled: true, recoveryCodes: ['AA11-BB22'] } })
      .mockResolvedValueOnce({ data: { recoveryCodes: ['CC33-DD44', 'EE55-FF66'] } })

    const firstMount = await mount(
      `
      <mol-auth-section
        [allowRegenerateRecoveryCodes]="true"
        [onTwoFactorRegenerated]="props['onTwoFactorRegenerated']"
      ></mol-auth-section>
    `,
      { onTwoFactorRegenerated },
    )

    // Default Enable prompts for current password before setup, then code (no second password).
    buttonByText('Enable').click()
    await firstMount.flush()
    const setupPw = find<HTMLInputElement>('#tf-setup-password')
    fill(setupPw, 'my-pass')
    submitForm(setupPw.closest('form') as HTMLFormElement)
    await firstMount.flush()

    const dialog = find('[role="dialog"]')
    const tokenInput = inputByLabel('Authentication code', dialog)
    expect(dialog.querySelector('#tf-password')).toBeNull()
    fill(tokenInput, '123456')
    submitForm(tokenInput.closest('form') as HTMLFormElement)
    await firstMount.flush()

    // Recovery codes modal always renders Copy & Download even without requireRecoveryAck.
    expect(dialog.textContent).toContain('AA11-BB22')
    expect(dialog.querySelector('[data-mol-id="two-factor-recovery-copy"]')).toBeTruthy()
    expect(dialog.querySelector('[data-mol-id="two-factor-recovery-download"]')).toBeTruthy()
    buttonByText('Done', dialog).click()
    await firstMount.flush()

    // Regenerate recovery codes requires code + current password by default and shows fresh codes.
    find('[data-mol-id="two-factor-regenerate"]').click()
    await firstMount.flush()
    const regenDialog = find('[role="dialog"]')
    fill(inputByLabel('Authentication code', regenDialog), '654321')
    const regenPw = find<HTMLInputElement>('#tf-password', regenDialog)
    fill(regenPw, 'my-pass')
    submitForm(regenPw.closest('form') as HTMLFormElement)
    await firstMount.flush()

    expect(find('[role="dialog"]').textContent).toContain('CC33-DD44')
    expect(seams.http.post).toHaveBeenNthCalledWith(3, '/api/users/user-1/verify-two-factor', {
      action: 'regenerate',
      token: '654321',
      password: 'my-pass',
    })
    expect(onTwoFactorRegenerated).toHaveBeenCalledWith({
      recoveryCodes: ['CC33-DD44', 'EE55-FF66'],
    })
    // Two-factor remains enabled after regeneration.
    expect(document.querySelector('[data-mol-id="two-factor-regenerate"]')).toBeTruthy()
    expect(document.querySelector('[data-mol-id="two-factor-disable"]')).toBeTruthy()

    // Providing onTwoFactorRegenerate enables the button implicitly and supports auto-submit without password when disabled.
    for (const destroy of destroyMounted.splice(0)) destroy()
    const onTwoFactorRegenerate = vi.fn().mockResolvedValue({ recoveryCodes: ['GG77-HH88'] })
    const customRegenMount = await mount(
      `
      <mol-auth-section
        [twoFactorEnabled]="true"
        [requirePasswordForTwoFactorRegenerate]="false"
        [autoSubmitTwoFactorCode]="true"
        [onTwoFactorRegenerate]="props['onTwoFactorRegenerate']"
        [onTwoFactorRegenerated]="props['onTwoFactorRegenerated']"
      ></mol-auth-section>
    `,
      { onTwoFactorRegenerate, onTwoFactorRegenerated },
    )
    find('[data-mol-id="two-factor-regenerate"]').click()
    await customRegenMount.flush()
    const customDialog = find('[role="dialog"]')
    expect(customDialog.querySelector('#tf-password')).toBeNull()
    fill(inputByLabel('Authentication code', customDialog), '246810')
    await customRegenMount.flush()
    expect(onTwoFactorRegenerate).toHaveBeenCalledExactlyOnceWith({ token: '246810' })
    expect(find('[role="dialog"]').textContent).toContain('GG77-HH88')
  })

  it('AccountSection and LogOutDeleteSection show inline validation errors via noValidate and forward dataMolId', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined)
    const onDelete = vi.fn().mockResolvedValue(undefined)
    const onClose = vi.fn()
    const fields = [
      { name: 'backupEmail', label: 'Backup email', type: 'email' as const, sensitive: true },
    ]
    const initialValues = { backupEmail: 'old@example.com' }
    const singleDevice = [{ id: 'd1', name: 'Only Phone', platform: 'ios', isCurrent: true }]

    const { flush } = await mount(
      `
      <div mol-settings-container [onClose]="props['onClose']">
        <section
          mol-settings-account
          dataMolId="custom-account-section"
          [fields]="props['fields']"
          [initialValues]="props['initialValues']"
          [onSave]="props['onSave']"
          [reauthTwoFactor]="true"
        ></section>
        <section mol-settings-appearance dataMolId="custom-appearance-section"></section>
        <section mol-settings-billing upgradeTo="/plans" dataMolId="custom-billing-link-section"></section>
        <section
          mol-settings-devices
          dataMolId="custom-devices-section"
          [devices]="props['singleDevice']"
          [showCount]="true"
        ></section>
        <section mol-settings-notifications dataMolId="custom-notifications-section"></section>
        <section mol-settings-this-device dataMolId="custom-this-device-section"></section>
        <mol-log-out-delete-section
          dataMolId="custom-logout-section"
          [onDelete]="props['onDelete']"
          [requireTwoFactorOnDelete]="true"
        ></mol-log-out-delete-section>
      </div>
    `,
      { onClose, fields, initialValues, onSave, onDelete, singleDevice },
    )

    expect(document.querySelector('[data-mol-id="custom-account-section"]')).toBeTruthy()
    expect(document.querySelector('[data-mol-id="custom-appearance-section"]')).toBeTruthy()
    expect(document.querySelector('[data-mol-id="custom-billing-link-section"]')).toBeTruthy()
    expect(document.querySelector('[data-mol-id="custom-devices-section"]')).toBeTruthy()
    expect(document.querySelector('[data-mol-id="custom-notifications-section"]')).toBeTruthy()
    expect(document.querySelector('[data-mol-id="custom-this-device-section"]')).toBeTruthy()
    expect(document.querySelector('[data-mol-id="custom-logout-section"]')).toBeTruthy()
    expect(find('[data-mol-id="device-count"]').textContent?.trim()).toBe('1 device')

    // AccountSection: invalid email renders inline error without browser popover blocking submit.
    const emailInput = inputByLabel('Backup email')
    fill(emailInput, 'not-an-email')
    submitForm(emailInput.closest('form') as HTMLFormElement)
    await flush()
    expect(document.body.textContent).toContain('Enter a valid email address.')

    // Valid sensitive change -> Confirm Identity modal validates missing password inline.
    fill(emailInput, 'new@example.com')
    submitForm(emailInput.closest('form') as HTMLFormElement)
    await flush()
    const reauthDialog = find('[role="dialog"]')
    submitForm(find<HTMLFormElement>('form', reauthDialog))
    await flush()
    expect(reauthDialog.textContent).toContain('Enter your current password.')
    fill(inputByLabel('Current password', reauthDialog), 'pw')
    submitForm(find<HTMLFormElement>('form', reauthDialog))
    await flush()
    expect(reauthDialog.textContent).toContain('Enter your authentication code.')
    expect(onSave).not.toHaveBeenCalled()
    find('button[aria-label="Close"]', reauthDialog).click()
    await flush()

    // LogOutDeleteSection: validates missing password & 2FA code inline.
    buttonByText('Delete account').click()
    await flush()
    const deleteDialog = find('[role="dialog"]')
    submitForm(find<HTMLFormElement>('form', deleteDialog))
    await flush()
    expect(deleteDialog.textContent).toContain('Enter your current password.')
    fill(inputByLabel('Password', deleteDialog), 'pw')
    submitForm(find<HTMLFormElement>('form', deleteDialog))
    await flush()
    expect(deleteDialog.textContent).toContain('Enter your authentication code.')
    expect(onDelete).not.toHaveBeenCalled()
  })

  it('TiersUpgradeSection treats paid tiers missing stripePriceId as unavailable by default even with onSelectTier and allows unavailable: false opt-in', async () => {
    const onSelectTier = vi.fn().mockResolvedValue(undefined)

    // Summary layout: paid tier missing stripePriceId is unavailable even when onSelectTier is supplied.
    await mount(
      `
      <mol-tiers-upgrade-section
        layout="summary"
        [tiers]="props['tiers']"
        currentPlanKey="free"
        currentPlanName="Free"
        [isFree]="true"
        [onSelectTier]="props['onSelectTier']"
      ></mol-tiers-upgrade-section>
    `,
      {
        tiers: [
          { planKey: 'free', name: 'Free', prices: [] },
          {
            planKey: 'pro',
            name: 'Pro',
            prices: [{ stripePriceId: null, interval: 'month', priceLabel: '$9/mo' }],
          },
        ] as Tier[],
        onSelectTier,
      },
    )
    const summaryUnavail = document.querySelector<HTMLButtonElement>(
      '[data-mol-id="billing-unavailable"]',
    )
    expect(summaryUnavail?.disabled).toBe(true)
    expect(summaryUnavail?.textContent?.trim()).toBe('Unavailable')
    expect(
      Array.from(document.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === 'Upgrade',
      ),
    ).toBeUndefined()

    // Summary modal with mixed tiers: buyable tier is enabled and unconfigured tier renders disabled Unavailable.
    for (const destroy of destroyMounted.splice(0)) destroy()
    const mixedMount = await mount(
      `
      <mol-tiers-upgrade-section
        layout="summary"
        [tiers]="props['tiers']"
        currentPlanKey="free"
        currentPlanName="Free"
        [isFree]="true"
        [onSelectTier]="props['onSelectTier']"
      ></mol-tiers-upgrade-section>
    `,
      {
        tiers: [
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
        ] as Tier[],
        onSelectTier,
      },
    )
    buttonByText('Upgrade').click()
    await mixedMount.flush()
    const mixedDialog = find('[role="dialog"]')
    expect(buttonByText('Subscribe', mixedDialog).disabled).toBe(false)
    const modalUnavail = mixedDialog.querySelector<HTMLButtonElement>(
      '[data-mol-id="tier-modal-action-enterprise"]',
    )
    expect(modalUnavail?.disabled).toBe(true)
    expect(modalUnavail?.textContent?.trim()).toBe('Unavailable')

    // Cards layout: null or empty stripePriceId renders disabled Unavailable, while unavailable: false opts in.
    for (const destroy of destroyMounted.splice(0)) destroy()
    const cardsMount = await mount(
      `
      <mol-tiers-upgrade-section
        layout="cards"
        [tiers]="props['tiers']"
        currentPlanKey="free"
        currentPlanName="Free"
        [isFree]="true"
        [onSelectTier]="props['onSelectTier']"
      ></mol-tiers-upgrade-section>
    `,
      {
        tiers: [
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
        ] as Tier[],
        onSelectTier,
      },
    )
    const proBtn = document.querySelector<HTMLButtonElement>('[data-mol-id="tier-action-pro"]')
    const teamBtn = document.querySelector<HTMLButtonElement>('[data-mol-id="tier-action-team"]')
    const customBtn = document.querySelector<HTMLButtonElement>(
      '[data-mol-id="tier-action-custom"]',
    )
    expect(proBtn?.disabled).toBe(true)
    expect(proBtn?.textContent?.trim()).toBe('Unavailable')
    expect(teamBtn?.disabled).toBe(true)
    expect(teamBtn?.textContent?.trim()).toBe('Unavailable')
    expect(customBtn?.disabled).toBe(false)
    expect(customBtn?.textContent?.trim()).toBe('Subscribe')
    customBtn?.click()
    await cardsMount.flush()
    expect(onSelectTier).toHaveBeenCalledWith(
      expect.objectContaining({ planKey: 'custom' }),
      expect.objectContaining({ priceLabel: '$15/mo' }),
    )

    // Summary layout: unavailable: false allows non-Stripe onSelectTier checkout through the modal.
    for (const destroy of destroyMounted.splice(0)) destroy()
    const optInMount = await mount(
      `
      <mol-tiers-upgrade-section
        layout="summary"
        [tiers]="props['tiers']"
        currentPlanKey="free"
        currentPlanName="Free"
        [isFree]="true"
        [onSelectTier]="props['onSelectTier']"
      ></mol-tiers-upgrade-section>
    `,
      {
        tiers: [
          {
            planKey: 'custom',
            name: 'Custom',
            prices: [{ interval: 'month', priceLabel: '$15/mo' }],
            unavailable: false,
          },
        ] as Tier[],
        onSelectTier,
      },
    )
    buttonByText('Upgrade').click()
    await optInMount.flush()
    const optInDialog = find('[role="dialog"]')
    buttonByText('Subscribe', optInDialog).click()
    await optInMount.flush()
    expect(onSelectTier).toHaveBeenCalledTimes(2)
  })

  it('TiersUpgradeSection preserves Unavailable over generic actionLabel and supports per-state actionLabels', async () => {
    const onSelectTier = vi.fn().mockResolvedValue(undefined)
    const onCancel = vi.fn().mockResolvedValue(undefined)
    const tiers: Tier[] = [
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

    const cardsMount = await mount(
      `
      <mol-tiers-upgrade-section
        layout="cards"
        [tiers]="props['tiers']"
        currentPlanKey="monthly"
        currentPlanName="Monthly"
        [isFree]="false"
        [autoRenews]="false"
        [onSelectTier]="props['onSelectTier']"
        [onCancel]="props['onCancel']"
      ></mol-tiers-upgrade-section>
    `,
      { tiers, onSelectTier, onCancel },
    )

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

    expect(freeBtn?.textContent?.trim()).toBe('Switch to Free')
    expect(monthlyBtn?.textContent?.trim()).toBe('Renew Monthly')
    expect(yearlyBtn?.textContent?.trim()).toBe('Upgrade Yearly')
    expect(proBtn?.disabled).toBe(true)
    expect(proBtn?.textContent?.trim()).toBe('Unavailable')
    expect(enterpriseBtn?.disabled).toBe(true)
    expect(enterpriseBtn?.textContent?.trim()).toBe('Coming Soon')

    freeBtn?.click()
    await cardsMount.flush()
    expect(onCancel).toHaveBeenCalledTimes(1)
    monthlyBtn?.click()
    await cardsMount.flush()
    expect(onSelectTier).toHaveBeenCalledTimes(1)
    yearlyBtn?.click()
    await cardsMount.flush()
    expect(onSelectTier).toHaveBeenCalledTimes(2)

    // Summary modal applies the exact same per-state actionLabels and never overwrites Unavailable with actionLabel.
    for (const destroy of destroyMounted.splice(0)) destroy()
    const summaryMount = await mount(
      `
      <mol-tiers-upgrade-section
        layout="summary"
        [tiers]="props['tiers']"
        currentPlanKey="monthly"
        currentPlanName="Monthly"
        [isFree]="false"
        [autoRenews]="false"
        [onSelectTier]="props['onSelectTier']"
      ></mol-tiers-upgrade-section>
    `,
      { tiers, onSelectTier },
    )
    buttonByText('Change plan').click()
    await summaryMount.flush()
    const dialog = find('[role="dialog"]')
    expect(
      dialog.querySelector('[data-mol-id="tier-modal-action-monthly"]')?.textContent?.trim(),
    ).toBe('Renew Monthly')
    expect(
      dialog.querySelector('[data-mol-id="tier-modal-action-yearly"]')?.textContent?.trim(),
    ).toBe('Upgrade Yearly')
    const modalPro = dialog.querySelector<HTMLButtonElement>(
      '[data-mol-id="tier-modal-action-pro_unconfigured"]',
    )
    const modalEnt = dialog.querySelector<HTMLButtonElement>(
      '[data-mol-id="tier-modal-action-enterprise"]',
    )
    expect(modalPro?.disabled).toBe(true)
    expect(modalPro?.textContent?.trim()).toBe('Unavailable')
    expect(modalEnt?.disabled).toBe(true)
    expect(modalEnt?.textContent?.trim()).toBe('Coming Soon')
  })
})
