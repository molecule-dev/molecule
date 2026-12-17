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

describe('settings panel extensibility', () => {
  it('LogOutDeleteSection awaits onAfterLogout, supports custom onLogout and redirectTo', async () => {
    const afterGate = Promise.withResolvers<void>()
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
    expect(find('[data-mol-id="device-count"]').textContent).toBe('2')
    expect(document.body.textContent).toContain('3d ago')
    expect(find('h3').getAttribute('id')).toBe('devices-heading')

    const renameButtons = document.querySelectorAll<HTMLButtonElement>(
      '[data-mol-id="device-rename"]',
    )
    renameButtons[0].click()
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
    find<HTMLButtonElement>('[data-mol-id="device-revoke"]').click()
    await nextTick()
    find<HTMLButtonElement>('[data-mol-id="device-revoke-confirm"]').click()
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
})
