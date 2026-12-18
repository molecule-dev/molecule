// @vitest-environment jsdom

import '@molecule/app-framework-conformance/ui/setup'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref, type VNodeChild } from 'vue'

import type * as AppPush from '@molecule/app-push'
import type * as AppVue from '@molecule/app-vue'
import type * as AppVuePush from '@molecule/app-vue/push'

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

vi.mock('@molecule/app-vue', async (importOriginal) => ({
  ...(await importOriginal<typeof AppVue>()),
  useAuth: () => ({
    user: ref({ id: 'user-1', name: 'Ada', email: 'ada@example.test' }),
    logout,
  }),
  useAuthClient: () => ({}),
  useChangePassword: () => ({
    status: ref('idle'),
    error: ref(null),
    changePassword,
    reset: vi.fn(),
  }),
  useHttpClient: () => http,
  useRouter: () => ({ navigate }),
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>, options?: { defaultValue?: string }) =>
      (options?.defaultValue ?? key).replace(/\{\{(\w+)\}\}/g, (_, k: string) =>
        values && k in values ? String(values[k]) : `{{${k}}}`,
      ),
  }),
}))

vi.mock('@molecule/app-vue/push', async (importOriginal) => ({
  ...(await importOriginal<typeof AppVuePush>()),
  usePush: () => ({}),
}))

vi.mock('@molecule/app-push', async (importOriginal) => ({
  ...(await importOriginal<typeof AppPush>()),
  readCurrentDevicePushEnabled: async () => false,
  enablePushOnCurrentDevice: enablePush,
  disablePushOnCurrentDevice: disablePush,
}))

const disposers: Array<() => void> = []

/**
 * Mounts a render function into a fresh jsdom host and tracks cleanup.
 *
 * @param render - Vue render function returning the tree under test.
 * @returns The mounted host element.
 */
async function mount(render: () => VNodeChild): Promise<HTMLElement> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({ render })
  app.mount(host)
  disposers.push(() => {
    app.unmount()
    host.remove()
  })
  await nextTick()
  return host
}

/**
 * Finds a single DOM element matching `selector` within `root`, throwing if absent.
 *
 * @param selector - CSS selector.
 * @param root - Optional query root (defaults to `document`).
 * @returns The matched element.
 */
function find<T extends Element>(selector: string, root: ParentNode = document): T {
  const el = root.querySelector<T>(selector)
  if (!el) throw new Error(`Missing ${selector}`)
  return el
}

/**
 * Finds an input element by its associated `<label>` text within `root`.
 *
 * @param label - Exact trimmed label text.
 * @param root - Optional query root (defaults to `document`).
 * @returns The labeled input element.
 */
function inputByLabel(label: string, root: ParentNode = document): HTMLInputElement {
  const labelEl = Array.from(root.querySelectorAll('label')).find(
    (el) => el.textContent?.trim() === label,
  )
  const id = labelEl?.getAttribute('for')
  if (!id) throw new Error(`Missing label "${label}"`)
  const input = root.querySelector<HTMLInputElement>(`#${CSS.escape(id)}`)
  if (!input) throw new Error(`Missing input #${id} for "${label}"`)
  return input
}

/**
 * Finds a button by visible text or `aria-label` within `root`.
 *
 * @param name - Exact trimmed button text or `aria-label`.
 * @param root - Optional query root (defaults to `document`).
 * @returns The matched button element.
 */
function buttonByName(name: string, root: ParentNode = document): HTMLButtonElement {
  const btn = Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find(
    (el) => el.textContent?.trim() === name || el.getAttribute('aria-label') === name,
  )
  if (!btn) throw new Error(`Missing button "${name}"`)
  return btn
}

/**
 * Updates an input's value and dispatches a bubbling `input` event.
 *
 * @param input - The target input element.
 * @param value - The next value to enter.
 */
async function enter(input: HTMLInputElement, value: string): Promise<void> {
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await nextTick()
}

/**
 * Dispatches a cancelable submit event on the enclosing form.
 *
 * @param form - The target form element.
 */
async function submit(form: HTMLFormElement): Promise<void> {
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await nextTick()
}

beforeEach(() => {
  http.get.mockResolvedValue({ data: {} })
})

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  vi.resetAllMocks()
})

/**
 * Creates a promise along with its typed `resolve` and `reject` handles.
 *
 * @returns Deferred promise handles.
 */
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

    await mount(() =>
      h(SettingsContainer, { onClose }, () =>
        h(LogOutDeleteSection, {
          onLogout,
          onAfterLogout,
          redirectTo: '/',
          showDelete: false,
        }),
      ),
    )

    expect(document.querySelector('[data-mol-id="user-menu-delete-account"]')).toBeNull()
    buttonByName('Sign out').click()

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
    const mode = ref<'default' | 'custom'>('default')

    await mount(() =>
      h(SettingsContainer, { onClose }, () =>
        mode.value === 'default'
          ? h(LogOutDeleteSection, {
              confirmText: 'alice',
              confirmNormalizer: (v: string) => v.trim().toLowerCase(),
              deletePasswordField: 'currentPassword',
              requireTwoFactorOnDelete: true,
              redirectTo: '/',
            })
          : h(LogOutDeleteSection, {
              confirmText: 'alice',
              onDelete,
              onAfterDelete,
              redirectTo: '/',
            }),
      ),
    )

    buttonByName('Delete account').click()
    await nextTick()
    const dialog = find<HTMLElement>('[role="dialog"]')
    const confirmInput = inputByLabel('Type alice to confirm', dialog)
    const passwordInput = inputByLabel('Password', dialog)
    const codeInput = inputByLabel('Authentication code', dialog)
    const form = passwordInput.closest('form')!

    await enter(confirmInput, 'bob')
    await enter(passwordInput, 'secret-pw')
    await enter(codeInput, '123456')
    await submit(form)

    await vi.waitFor(() => expect(dialog.querySelector('[role="alert"]')).toBeTruthy())
    expect(http.delete).not.toHaveBeenCalled()

    await enter(confirmInput, '  ALICE ')
    await submit(form)

    await vi.waitFor(() =>
      expect(http.delete).toHaveBeenCalledExactlyOnceWith('/api/users/user-1', {
        data: { currentPassword: 'secret-pw', twoFactorCode: '123456' },
      }),
    )
    expect(navigate).toHaveBeenCalledWith('/')

    vi.clearAllMocks()
    mode.value = 'custom'
    await nextTick()

    buttonByName('Delete account').click()
    await nextTick()
    const d2 = find<HTMLElement>('[role="dialog"]')
    await enter(inputByLabel('Type alice to confirm', d2), 'alice')
    const pw2 = inputByLabel('Password', d2)
    await enter(pw2, 'pw-2')
    await submit(pw2.closest('form')!)

    await vi.waitFor(() =>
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

    await mount(() =>
      h(AuthSection, {
        requirePasswordForTwoFactorSetup: true,
        requireRecoveryAck: true,
        requireTwoFactorOnPasswordChange: 'when-enabled',
        onChangePassword,
      }),
    )

    buttonByName('Enable').click()
    await nextTick()
    const setupDialog = find<HTMLElement>('[role="dialog"]')
    const setupPw = inputByLabel('Current password', setupDialog)
    await enter(setupPw, 'my-pass')
    await submit(setupPw.closest('form')!)

    await vi.waitFor(() =>
      expect(http.post).toHaveBeenCalledWith('/api/users/user-1/verify-two-factor', {
        action: 'setup',
        password: 'my-pass',
      }),
    )

    await vi.waitFor(() => expect(setupDialog.querySelector('#tf-token')).toBeTruthy())
    const tokenInput = inputByLabel('Authentication code', setupDialog)
    await enter(tokenInput, '123456')
    await submit(tokenInput.closest('form')!)

    await vi.waitFor(() => expect(setupDialog.textContent).toContain('REC-1'))
    // Cannot close via Done or modal Close button before acknowledging.
    buttonByName('Done', setupDialog).click()
    await nextTick()
    expect(setupDialog.querySelector('[role="alert"]')).toBeTruthy()
    expect(setupDialog.textContent).toContain('REC-1')

    buttonByName('Close', setupDialog).click()
    await nextTick()
    expect(setupDialog.textContent).toContain('REC-1')

    // Check acknowledgment checkbox -> now Done closes cleanly.
    const ackCheckbox = find<HTMLInputElement>('input[type="checkbox"]', setupDialog)
    ackCheckbox.click()
    await nextTick()
    buttonByName('Done', setupDialog).click()
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull())

    // Now 2FA is enabled, so Change Password requires a 2FA code.
    buttonByName('Change password').click()
    await nextTick()
    const pwDialog = find<HTMLElement>('[role="dialog"]')
    await enter(inputByLabel('Current Password', pwDialog), 'old-pw')
    const newPw = inputByLabel('New Password', pwDialog)
    await enter(newPw, 'new-pw-1234')
    await enter(inputByLabel('Authentication code', pwDialog), '654321')
    await submit(newPw.closest('form')!)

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

    await mount(() =>
      h(AuthSection, {
        twoFactorEnabled: true,
        requireTwoFactorOnPasswordChange: 'when-enabled',
      }),
    )

    buttonByName('Change password').click()
    await nextTick()
    const pwDialog = find<HTMLElement>('[role="dialog"]')
    await enter(inputByLabel('Current Password', pwDialog), 'old-pw')
    const newPw = inputByLabel('New Password', pwDialog)
    await enter(newPw, 'new-pw-1234')
    await enter(inputByLabel('Authentication code', pwDialog), '654321')
    await submit(newPw.closest('form')!)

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

    await mount(() =>
      h(
        AccountSection,
        {
          fields,
          initialValues: {
            firstName: 'Ada',
            lastName: 'Lovelace',
            backupEmail: 'old@example.test',
          },
          onSave,
          reauthTwoFactor: true,
        },
        () => h('div', { 'data-testid': 'phone-row' }, 'Phone verification'),
      ),
    )

    expect(find('[data-testid="phone-row"]').textContent).toBe('Phone verification')
    await enter(inputByLabel('First name'), 'Augusta')
    buttonByName('Save').click()

    // Non-sensitive edit saves immediately without re-auth modal.
    await vi.waitFor(() =>
      expect(onSave).toHaveBeenCalledExactlyOnceWith({
        firstName: 'Augusta',
        lastName: 'Lovelace',
        backupEmail: 'old@example.test',
      }),
    )

    // Sensitive edit opens built-in Confirm Identity modal with password + 2FA.
    await enter(inputByLabel('Backup email'), 'new@example.test')
    buttonByName('Save').click()

    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeTruthy())
    const reauthDialog = find<HTMLElement>('[role="dialog"]')
    const pwInput = inputByLabel('Current password', reauthDialog)
    await enter(pwInput, 'pw-reauth')
    await enter(inputByLabel('Authentication code', reauthDialog), '112233')
    await submit(pwInput.closest('form')!)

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
  })

  it('NotificationsSection supports onEnable, onDisable, and loadEnabled overrides', async () => {
    const loadEnabled = vi.fn().mockResolvedValue(false)
    const onEnable = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, reason: 'permission-denied' })
      .mockResolvedValueOnce(true)
    const onDisable = vi.fn().mockResolvedValue(true)
    const onToggle = vi.fn()

    await mount(() =>
      h(NotificationsSection, {
        loadEnabled,
        onEnable,
        onDisable,
        onToggle,
      }),
    )

    const toggle = find<HTMLButtonElement>('[role="switch"][aria-label="Push notifications"]')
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

    await mount(() =>
      h(DevicesSection, {
        allowRename: true,
        onRename,
        onRevoke,
        keepRevokedVisible: true,
        showCount: true,
        showLastSeen: true,
        headingId: 'devices-heading',
      }),
    )

    await vi.waitFor(() => expect(document.body.textContent).toContain('Laptop'))
    expect(find('[data-mol-id="device-count"]').textContent).toBe('2 devices')
    expect(document.body.textContent).toContain('3d ago')
    expect(find('h3').getAttribute('id')).toBe('devices-heading')
    expect(document.querySelector('[data-mol-id="device"][data-device-id="d1"]')).toBeTruthy()
    expect(document.querySelector('[data-mol-id="device"][data-device-id="d2"]')).toBeTruthy()

    buttonByName('Rename Phone').click()
    await nextTick()
    const dialog = find<HTMLElement>('[role="dialog"]')
    const nameInput = inputByLabel('Device name', dialog)
    await enter(nameInput, 'Work Phone')
    await submit(nameInput.closest('form')!)

    await vi.waitFor(() =>
      expect(onRename).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: 'd1' }),
        'Work Phone',
      ),
    )
    await vi.waitFor(() => expect(document.body.textContent).toContain('Work Phone'))

    // Revoke Laptop -> stays listed as "Device Revoked".
    buttonByName('Revoke Laptop').click()
    await nextTick()
    buttonByName('Confirm revoke Laptop').click()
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

    const CustomCardList = defineComponent({
      name: 'CustomCardList',
      setup() {
        const billing = useTiersUpgrade()
        return () =>
          h('div', [
            h('span', { 'data-testid': 'ctx-plan' }, billing.planKey ?? ''),
            ...billing.tiers.map((tier) =>
              h(
                'button',
                {
                  key: tier.planKey,
                  type: 'button',
                  onClick: () =>
                    void billing.startCheckout(
                      tier.prices[0]?.stripePriceId ?? '',
                      tier,
                      tier.prices[0],
                    ),
                },
                `Custom ${tier.name}`,
              ),
            ),
          ])
      },
    })

    const mode = ref<'cards' | 'custom'>('cards')

    await mount(() =>
      mode.value === 'cards'
        ? h(TiersUpgradeSection, {
            layout: 'cards',
            tiers,
            currentPlanKey: 'pro',
            currentPlanName: 'Pro',
            isFree: false,
            autoRenews: false,
            onSelectTier,
            onCancel,
          })
        : h(
            TiersUpgradeSection,
            {
              layout: 'custom',
              tiers,
              currentPlanKey: 'pro',
              onSelectTier,
            },
            () => h(CustomCardList),
          ),
    )

    expect(document.body.textContent).toContain('Current')
    expect(document.body.textContent).toContain('Unlimited sends')
    expect(document.body.textContent).toContain('Expires Dec 31')

    buttonByName('Downgrade').click()
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1))

    buttonByName('Renew').click()
    await vi.waitFor(() =>
      expect(onSelectTier).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ planKey: 'pro' }),
        expect.objectContaining({ stripePriceId: 'price_pro' }),
      ),
    )

    expect(buttonByName('Unavailable').hasAttribute('disabled')).toBe(true)

    // Custom composable layout reading useTiersUpgrade() from default slot (zero render* props).
    mode.value = 'custom'
    await nextTick()

    expect(find('[data-testid="ctx-plan"]').textContent).toBe('pro')
    buttonByName('Custom Pro').click()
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
    const twoFactorEnabled = ref(false)

    await mount(() =>
      h(AuthSection, {
        dataMolId: 'custom-auth-section',
        twoFactorEnabled: twoFactorEnabled.value,
        requirePasswordForTwoFactorSetup: true,
        requirePasswordForTwoFactorEnable: false,
        requirePasswordForTwoFactorDisable: true,
        autoSubmitTwoFactorCode: true,
        minPasswordLength: 8,
        onChangePassword,
        onTwoFactorSetup,
        onTwoFactorEnable,
        onTwoFactorDisable,
      }),
    )

    expect(document.querySelector('[data-mol-id="custom-auth-section"]')).toBeTruthy()

    // Inline noValidate validation + minPasswordLength in Change Password modal.
    buttonByName('Change password').click()
    await nextTick()
    let dialog = find<HTMLElement>('[role="dialog"]')
    await submit(find<HTMLFormElement>('form', dialog))
    await vi.waitFor(() => expect(dialog.textContent).toContain('Enter your current password.'))
    await enter(inputByLabel('Current Password', dialog), 'old-pass')
    await enter(inputByLabel('New Password', dialog), 'short')
    await submit(find<HTMLFormElement>('form', dialog))
    await vi.waitFor(() =>
      expect(dialog.textContent).toContain('Password must be at least 8 characters.'),
    )
    expect(onChangePassword).not.toHaveBeenCalled()
    buttonByName('Close', dialog).click()
    await nextTick()

    // Enable 2FA: password asked on setup, NOT repeated on enable verify step; QR rendered locally from keyUrl with otpauth:// link; 6-digit code auto-submits.
    buttonByName('Enable').click()
    await nextTick()
    dialog = find<HTMLElement>('[role="dialog"]')
    await submit(find<HTMLFormElement>('form', dialog))
    await vi.waitFor(() => expect(dialog.textContent).toContain('Enter your current password.'))

    await enter(inputByLabel('Current password', dialog), 'pw-once')
    await submit(find<HTMLFormElement>('form', dialog))
    await vi.waitFor(() =>
      expect(onTwoFactorSetup).toHaveBeenCalledExactlyOnceWith({ password: 'pw-once' }),
    )

    await vi.waitFor(() =>
      expect(dialog.querySelector('a[aria-label="Open in authenticator app"]')).toBeTruthy(),
    )
    const qrLink = find<HTMLAnchorElement>('a[aria-label="Open in authenticator app"]', dialog)
    expect(qrLink.getAttribute('href')).toBe(
      'otpauth://totp/App:user@example.com?secret=JBSWY3DPEHPK3PXP&issuer=App',
    )
    const qrImg = qrLink.querySelector('img')
    expect(qrImg?.getAttribute('src')).toMatch(/^data:image\/svg\+xml;charset=utf-8,/)
    // Password field is NOT shown again because requirePasswordForTwoFactorEnable is false.
    expect(dialog.querySelector('#tf-password')).toBeNull()

    // Auto-submit on 6-digit code.
    await enter(inputByLabel('Authentication code', dialog), '654321')
    await vi.waitFor(() =>
      expect(onTwoFactorEnable).toHaveBeenCalledExactlyOnceWith({ token: '654321' }),
    )

    // Disable 2FA: STILL requires password because requirePasswordForTwoFactorDisable is true.
    twoFactorEnabled.value = true
    await nextTick()
    buttonByName('Disable').click()
    await nextTick()
    dialog = find<HTMLElement>('[role="dialog"]')
    expect(inputByLabel('Current password', dialog)).toBeTruthy()
    await enter(inputByLabel('Authentication code', dialog), '123456')
    await submit(find<HTMLFormElement>('form', dialog))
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

    await mount(() =>
      h(TiersUpgradeSection, {
        dataMolId: 'custom-billing-section',
        layout: 'cards',
        tiers,
        currentPlanKey: 'monthly',
        currentPlanName: 'Monthly',
        isFree: false,
        autoRenews: false,
        onSelectTier,
        onCancel,
      }),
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
    const monthlyBtn = document.querySelector<HTMLButtonElement>(
      '[data-mol-id="tier-action-monthly"]',
    )
    expect(monthlyBtn?.disabled).toBe(true)
    expect(monthlyBtn?.textContent).toBe('Unavailable')

    // Purchase shows transient doneLabel ("Purchased!").
    buttonByName('Purchase').click()
    await vi.waitFor(() => expect(onSelectTier).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(buttonByName('Purchased!')).toBeTruthy())

    // Downgrade shows transient doneLabel ("Downgraded!").
    buttonByName('Downgrade').click()
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(buttonByName('Downgraded!')).toBeTruthy())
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

    const CustomOpener = defineComponent({
      name: 'CustomOpener',
      setup() {
        const { openUpgradeModal } = useTiersUpgrade()
        return () => h('button', { type: 'button', onClick: openUpgradeModal }, 'Open plans')
      },
    })

    const mode = ref<'summary' | 'custom' | 'unavailable' | 'unavailable-paid' | 'auto-renew'>(
      'summary',
    )

    await mount(() => {
      if (mode.value === 'summary') {
        return h(TiersUpgradeSection, {
          layout: 'summary',
          tiers,
          currentPlanKey: 'monthly',
          currentPlanName: 'Monthly',
          isFree: false,
          autoRenews: false,
          onSelectTier,
        })
      }
      if (mode.value === 'auto-renew') {
        return h(TiersUpgradeSection, {
          layout: 'summary',
          tiers,
          currentPlanKey: 'monthly',
          currentPlanName: 'Monthly',
          isFree: false,
          autoRenews: true,
          onSelectTier,
        })
      }
      if (mode.value === 'unavailable-paid') {
        return h(TiersUpgradeSection, {
          layout: 'summary',
          tiers: [
            {
              planKey: 'monthly',
              name: 'Monthly',
              prices: [{ interval: 'month', priceLabel: '$5/mo' }],
              unavailable: true,
            },
          ],
          currentPlanKey: 'monthly',
          currentPlanName: 'Monthly',
          isFree: false,
          autoRenews: false,
        })
      }
      if (mode.value === 'custom') {
        return h(
          TiersUpgradeSection,
          {
            layout: 'custom',
            tiers,
            currentPlanKey: 'free',
            currentPlanName: 'Free',
            isFree: true,
            onSelectTier,
          },
          () => h(CustomOpener),
        )
      }
      return h(TiersUpgradeSection, {
        layout: 'summary',
        tiers: [
          {
            planKey: 'pro',
            name: 'Pro',
            prices: [{ interval: 'month', priceLabel: '$9' }],
            unavailable: true,
          },
        ],
        currentPlanKey: 'free',
        currentPlanName: 'Free',
        isFree: true,
      })
    })

    // Summary row shows current tier statusNote AND Change plan, hiding Cancel because autoRenews is false.
    expect(document.querySelector('[data-mol-id="tier-status-monthly"]')?.textContent).toBe(
      'Expires Jan 1',
    )
    expect(document.querySelector('[data-mol-id="billing-cancel-subscription"]')).toBeNull()
    buttonByName('Change plan').click()
    await nextTick()

    const dialog = find<HTMLElement>('[role="dialog"]')
    expect(dialog.textContent).toContain('Save 20% billed annually')
    expect(dialog.querySelector('[aria-label="Not included: Priority support"]')).toBeTruthy()
    expect(buttonByName('Renew', dialog)).toBeTruthy()
    expect(buttonByName('Switch to Yearly', dialog)).toBeTruthy()

    buttonByName('Switch to Yearly', dialog).click()
    await vi.waitFor(() =>
      expect(onSelectTier).toHaveBeenCalledWith(
        expect.objectContaining({ planKey: 'yearly' }),
        expect.objectContaining({ stripePriceId: 'price_yr' }),
      ),
    )
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull())

    // Custom layout can open the modal via useTiersUpgrade().openUpgradeModal().
    mode.value = 'custom'
    await nextTick()
    buttonByName('Open plans').click()
    await nextTick()
    const customDialog = find<HTMLElement>('[role="dialog"]')
    expect(customDialog).toBeTruthy()
    expect(buttonByName('Switch to Yearly', customDialog)).toBeTruthy()

    // Dev setup with only unavailable paid tiers shows disabled Unavailable button in summary.
    buttonByName('Close', customDialog).click()
    await nextTick()
    mode.value = 'unavailable'
    await nextTick()
    const unavail = document.querySelector<HTMLButtonElement>('[data-mol-id="billing-unavailable"]')
    expect(unavail?.disabled).toBe(true)

    // Non-auto-renewing paid summary with only unavailable paid tiers shows disabled Unavailable button and no Cancel.
    mode.value = 'unavailable-paid'
    await nextTick()
    const paidUnavail = document.querySelector<HTMLButtonElement>(
      '[data-mol-id="billing-unavailable"]',
    )
    expect(paidUnavail?.disabled).toBe(true)
    expect(document.querySelector('[data-mol-id="billing-cancel-subscription"]')).toBeNull()

    // Auto-renewing paid summary shows BOTH Change plan and Cancel.
    mode.value = 'auto-renew'
    await nextTick()
    expect(buttonByName('Change plan')).toBeTruthy()
    expect(buttonByName('Cancel')).toBeTruthy()
  })

  it('TiersUpgradeSection respects uncontrolled GET /api/billing/status autoRenews: false in summary layout', async () => {
    http.get.mockImplementation(async (url: string) => {
      if (url === '/api/billing/status') {
        return { data: { planKey: 'pro', name: 'Pro', isFree: false, autoRenews: false } }
      }
      if (url === '/api/billing/tiers') {
        return {
          data: {
            data: [
              {
                key: 'pro',
                name: 'Pro',
                prices: [{ stripePriceId: 'price_pro', period: 'month', price: '$9/mo' }],
              },
            ],
          },
        }
      }
      return { data: {} }
    })

    await mount(() => h(TiersUpgradeSection))

    await vi.waitFor(() => expect(buttonByName('Renew')).toBeTruthy())
    expect(document.querySelector('[data-mol-id="billing-cancel-subscription"]')).toBeNull()
  })

  it('AuthSection defaults password re-auth on setup/disable, always shows recovery Copy/Download, and supports regenerate', async () => {
    const onTwoFactorRegenerated = vi.fn()
    http.post
      .mockResolvedValueOnce({ data: { secret: 'DEF-SEC' } })
      .mockResolvedValueOnce({ data: { twoFactorEnabled: true, recoveryCodes: ['AA11-BB22'] } })
      .mockResolvedValueOnce({ data: { recoveryCodes: ['CC33-DD44', 'EE55-FF66'] } })

    await mount(() =>
      h(AuthSection, {
        allowRegenerateRecoveryCodes: true,
        onTwoFactorRegenerated,
      }),
    )

    // Default Enable prompts for current password before setup, then code (no second password).
    buttonByName('Enable').click()
    await nextTick()
    const dialog = find<HTMLElement>('[role="dialog"]')
    const setupPw = find<HTMLInputElement>('#tf-setup-password', dialog)
    await enter(setupPw, 'my-pass')
    await submit(setupPw.closest('form')!)

    await vi.waitFor(() => expect(dialog.querySelector('#tf-token')).toBeTruthy())
    expect(dialog.querySelector('#tf-password')).toBeNull()
    const tokenInput = inputByLabel('Authentication code', dialog)
    await enter(tokenInput, '123456')
    await submit(tokenInput.closest('form')!)

    // Recovery codes modal always renders Copy & Download even without requireRecoveryAck.
    await vi.waitFor(() => expect(dialog.textContent).toContain('AA11-BB22'))
    expect(dialog.querySelector('[data-mol-id="two-factor-recovery-copy"]')).toBeTruthy()
    expect(dialog.querySelector('[data-mol-id="two-factor-recovery-download"]')).toBeTruthy()
    buttonByName('Done', dialog).click()
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull())

    // Regenerate recovery codes requires code + current password by default and shows fresh codes.
    find<HTMLButtonElement>('[data-mol-id="two-factor-regenerate"]').click()
    await nextTick()
    const regenDialog = find<HTMLElement>('[role="dialog"]')
    await enter(inputByLabel('Authentication code', regenDialog), '654321')
    const regenPw = find<HTMLInputElement>('#tf-password', regenDialog)
    await enter(regenPw, 'my-pass')
    await submit(regenPw.closest('form')!)

    await vi.waitFor(() => expect(regenDialog.textContent).toContain('CC33-DD44'))
    expect(http.post).toHaveBeenNthCalledWith(3, '/api/users/user-1/verify-two-factor', {
      action: 'regenerate',
      token: '654321',
      password: 'my-pass',
    })
    expect(onTwoFactorRegenerated).toHaveBeenCalledWith({
      recoveryCodes: ['CC33-DD44', 'EE55-FF66'],
    })
    buttonByName('Done', regenDialog).click()
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull())
    expect(document.querySelector('[data-mol-id="two-factor-regenerate"]')).toBeTruthy()
    expect(document.querySelector('[data-mol-id="two-factor-disable"]')).toBeTruthy()
  })

  it('AuthSection supports custom onTwoFactorRegenerate handler with autoSubmitTwoFactorCode', async () => {
    const onTwoFactorRegenerate = vi.fn().mockResolvedValue({ recoveryCodes: ['GG77-HH88'] })
    const onTwoFactorRegenerated = vi.fn()

    await mount(() =>
      h(AuthSection, {
        twoFactorEnabled: true,
        requirePasswordForTwoFactorRegenerate: false,
        autoSubmitTwoFactorCode: true,
        onTwoFactorRegenerate,
        onTwoFactorRegenerated,
      }),
    )

    find<HTMLButtonElement>('[data-mol-id="two-factor-regenerate"]').click()
    await nextTick()
    const dialog = find<HTMLElement>('[role="dialog"]')
    expect(dialog.querySelector('#tf-password')).toBeNull()
    await enter(inputByLabel('Authentication code', dialog), '777888')

    await vi.waitFor(() =>
      expect(onTwoFactorRegenerate).toHaveBeenCalledExactlyOnceWith({ token: '777888' }),
    )
    await vi.waitFor(() => expect(dialog.textContent).toContain('GG77-HH88'))
    expect(onTwoFactorRegenerated).toHaveBeenCalledWith({ recoveryCodes: ['GG77-HH88'] })
  })

  it('AccountSection and LogOutDeleteSection show inline validation errors via noValidate and forward dataMolId', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined)
    const onDelete = vi.fn().mockResolvedValue(undefined)

    await mount(() =>
      h(SettingsContainer, { onClose: vi.fn() }, () => [
        h(AccountSection, {
          dataMolId: 'custom-account-section',
          fields: [{ name: 'backupEmail', label: 'Backup email', type: 'email', sensitive: true }],
          initialValues: { backupEmail: 'old@example.com' },
          onSave,
          reauthTwoFactor: true,
        }),
        h(LogOutDeleteSection, {
          dataMolId: 'custom-logout-section',
          onDelete,
          requireTwoFactorOnDelete: true,
        }),
      ]),
    )

    expect(document.querySelector('[data-mol-id="custom-account-section"]')).toBeTruthy()
    expect(document.querySelector('[data-mol-id="custom-logout-section"]')).toBeTruthy()

    // AccountSection: invalid email renders inline error without browser popover blocking submit.
    const emailInput = inputByLabel('Backup email')
    await enter(emailInput, 'not-an-email')
    await submit(emailInput.closest('form')!)
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain('Enter a valid email address.'),
    )

    // Valid sensitive change -> Confirm Identity modal validates missing password inline.
    await enter(emailInput, 'new@example.com')
    await submit(emailInput.closest('form')!)
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeTruthy())
    const reauthDialog = find<HTMLElement>('[role="dialog"]')
    await submit(find<HTMLFormElement>('form', reauthDialog))
    await vi.waitFor(() =>
      expect(reauthDialog.textContent).toContain('Enter your current password.'),
    )
    await enter(inputByLabel('Current password', reauthDialog), 'pw')
    await submit(find<HTMLFormElement>('form', reauthDialog))
    await vi.waitFor(() =>
      expect(reauthDialog.textContent).toContain('Enter your authentication code.'),
    )
    expect(onSave).not.toHaveBeenCalled()
    buttonByName('Close', reauthDialog).click()
    await nextTick()

    // LogOutDeleteSection: validates missing password & 2FA code inline.
    buttonByName('Delete account').click()
    await nextTick()
    const deleteDialog = find<HTMLElement>('[role="dialog"]')
    await submit(find<HTMLFormElement>('form', deleteDialog))
    await vi.waitFor(() =>
      expect(deleteDialog.textContent).toContain('Enter your current password.'),
    )
    await enter(inputByLabel('Password', deleteDialog), 'pw')
    await submit(find<HTMLFormElement>('form', deleteDialog))
    await vi.waitFor(() =>
      expect(deleteDialog.textContent).toContain('Enter your authentication code.'),
    )
    expect(onDelete).not.toHaveBeenCalled()
  })

  it('TiersUpgradeSection treats paid tiers missing stripePriceId as unavailable by default even with onSelectTier and allows unavailable: false opt-in', async () => {
    const onSelectTier = vi.fn().mockResolvedValue(undefined)

    // Summary layout: paid tier missing stripePriceId is unavailable even when onSelectTier is supplied.
    await mount(() =>
      h(TiersUpgradeSection, {
        layout: 'summary',
        tiers: [
          { planKey: 'free', name: 'Free', prices: [] },
          {
            planKey: 'pro',
            name: 'Pro',
            prices: [{ stripePriceId: null, interval: 'month', priceLabel: '$9/mo' }],
          },
        ],
        currentPlanKey: 'free',
        currentPlanName: 'Free',
        isFree: true,
        onSelectTier,
      }),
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
    while (disposers.length) disposers.pop()?.()
    await mount(() =>
      h(TiersUpgradeSection, {
        layout: 'summary',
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
        ],
        currentPlanKey: 'free',
        currentPlanName: 'Free',
        isFree: true,
        onSelectTier,
      }),
    )
    buttonByName('Upgrade').click()
    await nextTick()
    const mixedDialog = find<HTMLElement>('[role="dialog"]')
    expect(buttonByName('Subscribe', mixedDialog).disabled).toBe(false)
    const modalUnavail = mixedDialog.querySelector<HTMLButtonElement>(
      '[data-mol-id="tier-modal-action-enterprise"]',
    )
    expect(modalUnavail?.disabled).toBe(true)
    expect(modalUnavail?.textContent?.trim()).toBe('Unavailable')

    // Cards layout: null or empty stripePriceId renders disabled Unavailable, while unavailable: false opts in.
    while (disposers.length) disposers.pop()?.()
    await mount(() =>
      h(TiersUpgradeSection, {
        layout: 'cards',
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
        ],
        currentPlanKey: 'free',
        currentPlanName: 'Free',
        isFree: true,
        onSelectTier,
      }),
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
    await vi.waitFor(() =>
      expect(onSelectTier).toHaveBeenCalledWith(
        expect.objectContaining({ planKey: 'custom' }),
        expect.objectContaining({ priceLabel: '$15/mo' }),
      ),
    )

    // Summary layout: unavailable: false allows non-Stripe onSelectTier checkout through the modal.
    while (disposers.length) disposers.pop()?.()
    await mount(() =>
      h(TiersUpgradeSection, {
        layout: 'summary',
        tiers: [
          {
            planKey: 'custom',
            name: 'Custom',
            prices: [{ interval: 'month', priceLabel: '$15/mo' }],
            unavailable: false,
          },
        ],
        currentPlanKey: 'free',
        currentPlanName: 'Free',
        isFree: true,
        onSelectTier,
      }),
    )
    buttonByName('Upgrade').click()
    await nextTick()
    const optInDialog = find<HTMLElement>('[role="dialog"]')
    buttonByName('Subscribe', optInDialog).click()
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

    await mount(() =>
      h(TiersUpgradeSection, {
        layout: 'cards',
        tiers,
        currentPlanKey: 'monthly',
        currentPlanName: 'Monthly',
        isFree: false,
        autoRenews: false,
        onSelectTier,
        onCancel,
      }),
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
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1))
    monthlyBtn?.click()
    await vi.waitFor(() => expect(onSelectTier).toHaveBeenCalledTimes(1))
    yearlyBtn?.click()
    await vi.waitFor(() => expect(onSelectTier).toHaveBeenCalledTimes(2))

    // Summary modal applies the exact same per-state actionLabels and never overwrites Unavailable with actionLabel.
    while (disposers.length) disposers.pop()?.()
    await mount(() =>
      h(TiersUpgradeSection, {
        layout: 'summary',
        tiers,
        currentPlanKey: 'monthly',
        currentPlanName: 'Monthly',
        isFree: false,
        autoRenews: false,
        onSelectTier,
      }),
    )
    buttonByName('Change plan').click()
    await nextTick()
    const dialog = find<HTMLElement>('[role="dialog"]')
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
