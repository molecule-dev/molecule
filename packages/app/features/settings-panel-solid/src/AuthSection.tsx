/**
 * The authentication section: change password and two-factor.
 *
 * @module
 */

import { createSignal, For, type JSX, onCleanup, Show } from 'solid-js'

import type { UserProfile } from '@molecule/app-auth'
import { serverErrorMessage } from '@molecule/app-http'
import { useAuth, useChangePassword, useHttpClient, useTranslation } from '@molecule/app-solid'
import { getClassMap, molIdProps } from '@molecule/app-ui'
import { Alert, Button, Flex, Input, Modal } from '@molecule/app-ui-solid'

/** The two-factor enrollment payload `POST /users/:id/verify-two-factor` answers with. */
export interface TwoFactorSetup {
  QRImageUrl?: string
  keyUrl?: string
  secret?: string
}

/** Options for {@link AuthSection}. */
export interface AuthSectionProps {
  /** Content to render inside the section after its built-in controls. */
  children?: JSX.Element
  /** Additional classes on the section root. */
  className?: string
  /**
   * Show the two-factor row. Set false when the API has no two-factor provider
   * (no `POST /users/:id/verify-two-factor` route). Default true.
   */
  twoFactor?: boolean
  /** Require and send the current password when the two-factor endpoint verifies it. */
  requirePasswordForTwoFactor?: boolean
  /** Receives the server's response body after enabling two-factor authentication. */
  onTwoFactorEnabled?: (result: unknown) => void
}

/**
 * Authentication section — change password (modal) + two-factor (TOTP) setup.
 *
 * Two-factor uses the real enrollment flow against the user resource's
 * `POST /users/:id/verify-two-factor` endpoint (`@molecule/api-two-factor`):
 * - Enable → `{action:'setup'}` returns a QR code + secret to scan into an
 *   authenticator app → user enters the 6-digit code → `{action:'enable', token}`.
 * - Disable → user enters a current code → `{action:'disable', token}`.
 * The current status is read from `/users/me`. (This replaces the previous
 * boolean toggle, which PATCHed `twoFactorEnabled` — a field the update
 * handler deliberately ignores — so it never actually enrolled 2FA.)
 *
 * Auto-hides for OAuth-only users (`user.oauthServer` truthy) since
 * password / 2FA wouldn't apply. Pass `twoFactor={false}` when the app's API
 * has no two-factor provider: it then serves no `verify-two-factor` route, so
 * the section shows only the password change and reads no 2FA status.
 *
 * @param props - The section's options.
 * @param props.twoFactor - Show the two-factor row (default true).
 * @returns The authentication settings section.
 */
export function AuthSection(props: AuthSectionProps = {}): JSX.Element {
  const twoFactor = (): boolean => props.twoFactor !== false
  const cm = getClassMap()
  const { t } = useTranslation()
  const { user } = useAuth<UserProfile>()
  const http = useHttpClient()
  const { status, error, changePassword, reset } = useChangePassword()

  const [showModal, setShowModal] = createSignal(false)
  const [currentPassword, setCurrentPassword] = createSignal('')
  const [newPassword, setNewPassword] = createSignal('')

  const userId = (): string | undefined => user()?.id
  const [twoFactorEnabled, setTwoFactorEnabled] = createSignal(false)
  const [tfModal, setTfModal] = createSignal<null | 'enable' | 'disable' | 'recovery'>(null)
  const [tfSetup, setTfSetup] = createSignal<TwoFactorSetup | null>(null)
  const [tfToken, setTfToken] = createSignal('')
  const [tfPassword, setTfPassword] = createSignal('')
  const [recoveryCodes, setRecoveryCodes] = createSignal<string[]>([])
  const [tfLoading, setTfLoading] = createSignal(false)
  const [tfError, setTfError] = createSignal('')

  // Read the persisted 2FA status from /users/me on mount (authenticated non-OAuth users only).
  let cancelled = false
  onCleanup(() => {
    cancelled = true
  })
  if (twoFactor() && userId() && !user()?.oauthServer) {
    void http
      .get<{ props?: { twoFactorEnabled?: boolean }; twoFactorEnabled?: boolean }>('/api/users/me')
      .then((res) => {
        if (cancelled) return
        const body = (res as { data?: Record<string, unknown> }).data ?? res
        const u = ((body as { props?: Record<string, unknown> }).props ?? body) as {
          twoFactorEnabled?: boolean
        }
        setTwoFactorEnabled(Boolean(u?.twoFactorEnabled))
      })
      .catch((_error) => {
        /* status read is best-effort; defaults to disabled */
      })
  }

  const closeTf = (): void => {
    setTfModal(null)
    setTfSetup(null)
    setTfToken('')
    setTfPassword('')
    setRecoveryCodes([])
    setTfError('')
  }

  const startEnable = async (): Promise<void> => {
    const id = userId()
    if (!id) return
    setTfError('')
    setTfLoading(true)
    setTfModal('enable')
    try {
      const res = await http.post<TwoFactorSetup>(`/api/users/${id}/verify-two-factor`, {
        action: 'setup',
      })
      const data = ((res as { data?: TwoFactorSetup }).data ?? res) as TwoFactorSetup
      setTfSetup(data)
    } catch (err) {
      setTfError(
        serverErrorMessage(err) ??
          t('settings.twoFactorUnavailable', undefined, {
            defaultValue: 'Two-factor authentication is not available for this app.',
          }),
      )
    } finally {
      setTfLoading(false)
    }
  }

  const submitTf = async (action: 'enable' | 'disable'): Promise<void> => {
    const id = userId()
    if (!id || tfLoading() || !tfToken() || (props.requirePasswordForTwoFactor && !tfPassword()))
      return
    setTfError('')
    setTfLoading(true)
    let result: { recoveryCodes?: string[] } | undefined
    try {
      const response = await http.post<{ recoveryCodes?: string[] }>(
        `/api/users/${id}/verify-two-factor`,
        {
          action,
          token: tfToken(),
          ...(props.requirePasswordForTwoFactor ? { password: tfPassword() } : {}),
        },
      )
      result = response && 'data' in response ? response.data : response
    } catch (err) {
      setTfError(
        serverErrorMessage(err) ??
          t('settings.twoFactorInvalidCode', undefined, { defaultValue: 'Invalid code' }),
      )
      return
    } finally {
      setTfLoading(false)
    }
    if (cancelled || userId() !== id) return

    setTwoFactorEnabled(action === 'enable')
    const codes = result?.recoveryCodes
    const validCodes =
      action === 'enable' && Array.isArray(codes)
        ? [...new Set(codes.filter((code) => typeof code === 'string'))]
        : []
    if (validCodes.length > 0) {
      setTfModal('recovery')
      setRecoveryCodes(validCodes)
      setTfSetup(null)
      setTfToken('')
      setTfPassword('')
    } else {
      closeTf()
    }
    if (action === 'enable') props.onTwoFactorEnabled?.(result)
  }

  const handleChangePassword = async (e: Event): Promise<void> => {
    e.preventDefault()
    try {
      await changePassword(currentPassword(), newPassword())
      setShowModal(false)
      setCurrentPassword('')
      setNewPassword('')
      reset()
    } catch (_error) {
      // Error tracked in hook state — useChangePassword surfaces it via `error`.
    }
  }

  return (
    <Show when={Boolean(user()) && !user()?.oauthServer}>
      <section class={props.className ? cm.cn(props.className) : undefined}>
        <h3 class={cm.cn(cm.sectionHeading, cm.sp('mb', 3))}>
          {t('settings.authentication', undefined, { defaultValue: 'Authentication' })}
        </h3>
        <div class={cm.stack(3)}>
          <Button variant="outline" size="sm" onClick={() => setShowModal(true)}>
            {t('settings.changePassword', undefined, { defaultValue: 'Change password' })}
          </Button>
          <Show when={twoFactor()}>
            <Flex align="center" justify="between">
              <span class={cm.textSize('sm')}>
                {t('settings.twoFactor', undefined, { defaultValue: 'Two-factor authentication' })}
                <Show when={twoFactorEnabled()}>
                  <span class={cm.cn(cm.textSize('xs'), cm.textSubtle, cm.sp('ml', 2))}>
                    {t('settings.twoFactorOn', undefined, { defaultValue: 'On' })}
                  </span>
                </Show>
              </span>
              <Show
                when={twoFactorEnabled()}
                fallback={
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void startEnable()}
                    {...molIdProps('two-factor-enable')}
                  >
                    {t('settings.twoFactorEnable', undefined, { defaultValue: 'Enable' })}
                  </Button>
                }
              >
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setTfError('')
                    setTfToken('')
                    setTfModal('disable')
                  }}
                  {...molIdProps('two-factor-disable')}
                >
                  {t('settings.twoFactorDisable', undefined, { defaultValue: 'Disable' })}
                </Button>
              </Show>
            </Flex>
          </Show>
        </div>
        {props.children}
      </section>

      <Modal
        open={showModal()}
        onClose={() => {
          setShowModal(false)
          reset()
        }}
        title={t('settings.changePasswordModal.title', undefined, {
          defaultValue: 'Change Password',
        })}
      >
        <Show when={error()}>
          <Alert status="error" className={cm.sp('mb', 4)}>
            {errorMessage(error(), t)}
          </Alert>
        </Show>
        <form class={cm.stack(4)} onSubmit={(e) => void handleChangePassword(e)}>
          <div>
            <label for="current-pw" class={cm.formLabel}>
              {t('settings.changePasswordModal.currentPassword', undefined, {
                defaultValue: 'Current Password',
              })}
            </label>
            <Input
              id="current-pw"
              type="password"
              value={currentPassword()}
              onChange={(e) => setCurrentPassword((e.target as HTMLInputElement).value)}
              autoComplete="current-password"
              required
            />
          </div>
          <div>
            <label for="new-pw" class={cm.formLabel}>
              {t('settings.changePasswordModal.newPassword', undefined, {
                defaultValue: 'New Password',
              })}
            </label>
            <Input
              id="new-pw"
              type="password"
              value={newPassword()}
              onChange={(e) => setNewPassword((e.target as HTMLInputElement).value)}
              autoComplete="new-password"
              required
            />
          </div>
          <Button type="submit" fullWidth loading={status() === 'pending'}>
            {status() === 'pending'
              ? t('settings.changePasswordModal.changing', undefined, {
                  defaultValue: 'Changing...',
                })
              : t('settings.changePassword', undefined, { defaultValue: 'Change password' })}
          </Button>
        </form>
      </Modal>

      <Show when={twoFactor()}>
        <Modal
          open={tfModal() !== null}
          onClose={closeTf}
          title={
            tfModal() === 'recovery'
              ? t('settings.twoFactorRecoveryCodesTitle', undefined, {
                  defaultValue: 'Recovery codes',
                })
              : tfModal() === 'disable'
                ? t('settings.twoFactorDisableTitle', undefined, {
                    defaultValue: 'Disable two-factor authentication',
                  })
                : t('settings.twoFactorEnableTitle', undefined, {
                    defaultValue: 'Enable two-factor authentication',
                  })
          }
        >
          <Show when={tfModal() === 'recovery'}>
            <div class={cm.stack(4)}>
              <p class={cm.cn(cm.textSize('sm'), cm.textMuted)}>
                {t('settings.twoFactorRecoveryCodes', undefined, {
                  defaultValue:
                    'Save these recovery codes somewhere safe. Each code can be used once.',
                })}
              </p>
              <ul role="list" class={cm.stack(1)}>
                <For each={recoveryCodes()}>
                  {(code) => (
                    <li>
                      <code class={cm.textSize('sm')}>{code}</code>
                    </li>
                  )}
                </For>
              </ul>
              <Button fullWidth onClick={closeTf} {...molIdProps('two-factor-recovery-done')}>
                {t('settings.done', undefined, { defaultValue: 'Done' })}
              </Button>
            </div>
          </Show>
          <Show when={tfError()}>
            <Alert status="error" className={cm.sp('mb', 4)}>
              {tfError()}
            </Alert>
          </Show>
          <Show when={tfModal() === 'enable' && tfSetup()?.QRImageUrl}>
            <div class={cm.cn(cm.stack(3), cm.sp('mb', 4))}>
              <p class={cm.cn(cm.textSize('sm'), cm.textMuted)}>
                {t('settings.twoFactorScan', undefined, {
                  defaultValue:
                    'Scan this QR code with your authenticator app, then enter the 6-digit code.',
                })}
              </p>
              <img
                src={tfSetup()?.QRImageUrl}
                alt={t('settings.twoFactorQrAlt', undefined, {
                  defaultValue: 'Two-factor QR code',
                })}
                class={cm.cn(cm.mxAuto, cm.maxW('xs'))}
              />
              <Show when={tfSetup()?.secret}>
                <p class={cm.cn(cm.textSize('xs'), cm.textSubtle, cm.settingsPanelTwoFactorSecret)}>
                  {tfSetup()?.secret}
                </p>
              </Show>
            </div>
          </Show>
          <Show when={tfModal() === 'disable' || (tfModal() === 'enable' && tfSetup())}>
            <form
              class={cm.stack(4)}
              onSubmit={(e) => {
                e.preventDefault()
                void submitTf(tfModal() === 'disable' ? 'disable' : 'enable')
              }}
            >
              <div>
                <label for="tf-token" class={cm.formLabel}>
                  {t('settings.twoFactorCode', undefined, { defaultValue: 'Authentication code' })}
                </label>
                <Input
                  id="tf-token"
                  type="text"
                  value={tfToken()}
                  onChange={(e) => setTfToken((e.target as HTMLInputElement).value)}
                  autoComplete="one-time-code"
                  required
                />
              </div>
              <Show when={props.requirePasswordForTwoFactor}>
                <div>
                  <label for="tf-password" class={cm.formLabel}>
                    {t('settings.twoFactorPassword', undefined, {
                      defaultValue: 'Current password',
                    })}
                  </label>
                  <Input
                    id="tf-password"
                    {...molIdProps('two-factor-password')}
                    type="password"
                    value={tfPassword()}
                    onChange={(event) => setTfPassword((event.target as HTMLInputElement).value)}
                    autoComplete="current-password"
                    required
                  />
                </div>
              </Show>
              <Button
                type="submit"
                color={tfModal() === 'disable' ? 'error' : undefined}
                fullWidth
                loading={tfLoading()}
              >
                {tfModal() === 'disable'
                  ? t('settings.twoFactorDisable', undefined, { defaultValue: 'Disable' })
                  : t('settings.twoFactorVerify', undefined, { defaultValue: 'Verify & enable' })}
              </Button>
            </form>
          </Show>
        </Modal>
      </Show>
    </Show>
  )
}

/**
 * The change-password failure text: the error's own message, or the shared
 * fallback (the same rendering React's `error.message || t(...)` produces).
 *
 * @param failure - The hook's error value.
 * @param translate - The component's `t` function.
 * @returns The message to render.
 */
function errorMessage(failure: unknown, translate: ReturnType<typeof useTranslation>['t']): string {
  const message = failure instanceof Error ? failure.message : ''
  return (
    message ||
    translate('settings.changePasswordModal.error', undefined, {
      defaultValue: 'Failed to change password.',
    })
  )
}
