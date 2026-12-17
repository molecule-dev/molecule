/**
 * The authentication section: change password and two-factor.
 *
 * @module
 */

import {
  batch,
  createEffect,
  createMemo,
  createSignal,
  For,
  type JSX,
  onCleanup,
  Show,
} from 'solid-js'

import type { UserProfile } from '@molecule/app-auth'
import { serverErrorMessage } from '@molecule/app-http'
import { useAuth, useChangePassword, useHttpClient, useTranslation } from '@molecule/app-solid'
import { getClassMap, molIdProps } from '@molecule/app-ui'
import { Alert, Button, Checkbox, Flex, Input, Modal } from '@molecule/app-ui-solid'

import { buildQrSvgDataUrl, isOtpAuthUrl } from './qr.js'

/** The two-factor enrollment payload `POST /users/:id/verify-two-factor` answers with. */
export interface TwoFactorSetup {
  QRImageUrl?: string
  keyUrl?: string
  secret?: string
}

/** Response body returned by two-factor enrollment. */
export interface TwoFactorResult {
  recoveryCodes?: string[]
  [key: string]: unknown
}

/** Input handed to a custom {@link AuthSectionProps.onChangePassword} handler. */
export interface ChangePasswordInput {
  currentPassword: string
  newPassword: string
  twoFactorCode?: string
}

/**
 * Downloads plain text to the user's device when running in a browser DOM.
 *
 * @param filename - Suggested file name for the downloaded file.
 * @param content - UTF-8 text payload to save.
 */
function triggerTextDownload(filename: string, content: string): void {
  const dom = (
    globalThis as {
      document?: {
        createElement: (tag: string) => { href: string; download: string; click: () => void }
      }
    }
  ).document
  if (!dom || typeof URL === 'undefined' || !URL.createObjectURL) return
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  try {
    const a = dom.createElement('a')
    a.href = url
    a.download = filename
    a.click()
  } finally {
    URL.revokeObjectURL(url)
  }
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
  /** Optional controlled two-factor status; when omitted, reads `GET /api/users/me`. */
  twoFactorEnabled?: boolean
  /**
   * Require the current password alongside the authenticator code on enable or
   * disable. Defaults to false (so enable does not ask for the password twice
   * when setup already verified it). Override per action with
   * `requirePasswordForTwoFactorEnable` / `requirePasswordForTwoFactorDisable` /
   * `requirePasswordForTwoFactorRegenerate`.
   */
  requirePasswordForTwoFactor?: boolean
  /**
   * Require the current password alongside the authenticator code when enabling
   * two-factor authentication. Defaults to `requirePasswordForTwoFactor` (`false`).
   */
  requirePasswordForTwoFactorEnable?: boolean
  /**
   * Require the current password alongside the authenticator code when disabling
   * two-factor authentication. Defaults to `true` (matching `@molecule/api-resource-user`).
   */
  requirePasswordForTwoFactorDisable?: boolean
  /**
   * Require the current password alongside the authenticator code when regenerating
   * recovery codes. Defaults to `requirePasswordForTwoFactorDisable` (`true`).
   */
  requirePasswordForTwoFactorRegenerate?: boolean
  /**
   * Require the current password before initiating two-factor setup
   * (`{ action: 'setup', password }`). Defaults to `true` (matching `@molecule/api-resource-user`).
   */
  requirePasswordForTwoFactorSetup?: boolean
  /**
   * Show a button to regenerate single-use recovery codes when two-factor
   * authentication is enabled (`{ action: 'regenerate', token, password? }`).
   * Defaults to `true` when `onTwoFactorRegenerate` is provided, otherwise `false`.
   */
  allowRegenerateRecoveryCodes?: boolean
  /**
   * Automatically submit the two-factor enable or disable form as soon as a
   * 6-digit numeric code is entered (and the password is filled when required).
   * Defaults to false.
   */
  autoSubmitTwoFactorCode?: boolean
  /**
   * Minimum length required for a new password in the Change Password modal.
   * When set, shorter passwords fail inline before submitting.
   */
  minPasswordLength?: number
  /**
   * Require the user to check an acknowledgment checkbox before the
   * recovery-codes modal can be closed. Defaults to false.
   */
  requireRecoveryAck?: boolean
  /** Filename used when downloading recovery codes. Defaults to `'recovery-codes.txt'`. */
  recoveryCodesFilename?: string
  /**
   * Require a two-factor code when changing password. Pass `true` to always
   * require it, or `'when-enabled'` to require it whenever two-factor
   * authentication is enabled. Defaults to false.
   */
  requireTwoFactorOnPasswordChange?: boolean | 'when-enabled'
  /**
   * Custom password-change handler replacing `useChangePassword().changePassword`.
   * Receives `{ currentPassword, newPassword, twoFactorCode? }`.
   */
  onChangePassword?: (input: ChangePasswordInput) => void | Promise<void>
  /** Custom two-factor setup handler replacing `POST /api/users/:id/verify-two-factor { action: 'setup' }`. */
  onTwoFactorSetup?: (input: { password?: string }) => Promise<TwoFactorSetup>
  /** Custom two-factor enable handler replacing `POST /api/users/:id/verify-two-factor { action: 'enable' }`. */
  onTwoFactorEnable?: (input: {
    token: string
    password?: string
  }) => Promise<TwoFactorResult | void>
  /** Custom two-factor disable handler replacing `POST /api/users/:id/verify-two-factor { action: 'disable' }`. */
  onTwoFactorDisable?: (input: { token: string; password?: string }) => Promise<void>
  /** Custom recovery-code regeneration handler replacing `POST /api/users/:id/verify-two-factor { action: 'regenerate' }`. */
  onTwoFactorRegenerate?: (input: {
    token: string
    password?: string
  }) => Promise<TwoFactorResult | void>
  /** Receives the server's response body after enabling two-factor authentication. */
  onTwoFactorEnabled?: (result: unknown) => void
  /** Receives the server's response body after successful recovery-code regeneration. */
  onTwoFactorRegenerated?: (result: unknown) => void
  /** Optional `data-mol-id` attribute applied to the root section element. */
  dataMolId?: string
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
  const [pwTwoFactorCode, setPwTwoFactorCode] = createSignal('')
  const [pwPending, setPwPending] = createSignal(false)
  const [pwError, setPwError] = createSignal('')

  const userId = createMemo(() => user()?.id)
  const isOauthOnly = createMemo(() => Boolean(user()?.oauthServer))
  const [fetchedTwoFactorEnabled, setFetchedTwoFactorEnabled] = createSignal(false)
  const twoFactorEnabled = (): boolean =>
    props.twoFactorEnabled !== undefined ? props.twoFactorEnabled : fetchedTwoFactorEnabled()
  const [tfModal, setTfModal] = createSignal<
    null | 'enable' | 'disable' | 'regenerate' | 'recovery'
  >(null)
  const [tfSetup, setTfSetup] = createSignal<TwoFactorSetup | null>(null)
  const [tfToken, setTfToken] = createSignal('')
  const [tfPassword, setTfPassword] = createSignal('')
  const [recoveryCodes, setRecoveryCodes] = createSignal<string[]>([])
  const [recoveryAcked, setRecoveryAcked] = createSignal(false)
  const [recoveryAckError, setRecoveryAckError] = createSignal(false)
  const [recoveryCopied, setRecoveryCopied] = createSignal(false)
  const [tfLoading, setTfLoading] = createSignal(false)
  const [tfError, setTfError] = createSignal('')
  let lastAutoSubmittedToken = ''

  let unmounted = false
  onCleanup(() => {
    unmounted = true
  })

  // Read the persisted 2FA status from /users/me on mount (authenticated non-OAuth users only).
  createEffect(() => {
    if (!twoFactor() || props.twoFactorEnabled !== undefined || !userId() || isOauthOnly()) return
    let cancelled = false
    onCleanup(() => {
      cancelled = true
    })
    void http
      .get<{ props?: { twoFactorEnabled?: boolean }; twoFactorEnabled?: boolean }>('/api/users/me')
      .then((res) => {
        if (cancelled) return
        const body = (res as { data?: Record<string, unknown> }).data ?? res
        const u = ((body as { props?: Record<string, unknown> }).props ?? body) as {
          twoFactorEnabled?: boolean
        }
        setFetchedTwoFactorEnabled(Boolean(u?.twoFactorEnabled))
      })
      .catch((_error) => {
        /* status read is best-effort; defaults to disabled */
      })
  })

  const needsTwoFactorOnPasswordChange = (): boolean =>
    props.requireTwoFactorOnPasswordChange === true ||
    (props.requireTwoFactorOnPasswordChange === 'when-enabled' && twoFactorEnabled())
  const needPasswordOnSetup = (): boolean => props.requirePasswordForTwoFactorSetup ?? true
  const needPasswordOnEnable = (): boolean =>
    props.requirePasswordForTwoFactorEnable ?? props.requirePasswordForTwoFactor ?? false
  const needPasswordOnDisable = (): boolean => props.requirePasswordForTwoFactorDisable ?? true
  const needPasswordOnRegenerate = (): boolean =>
    props.requirePasswordForTwoFactorRegenerate ?? needPasswordOnDisable()
  const showRegenerateRecoveryCodes = (): boolean =>
    props.allowRegenerateRecoveryCodes ?? Boolean(props.onTwoFactorRegenerate)
  const needPasswordForActiveModal = (): boolean =>
    tfModal() === 'disable'
      ? needPasswordOnDisable()
      : tfModal() === 'regenerate'
        ? needPasswordOnRegenerate()
        : needPasswordOnEnable()
  const qrSrc = createMemo(() => {
    const setup = tfSetup()
    return setup?.QRImageUrl || (setup?.keyUrl ? buildQrSvgDataUrl(setup.keyUrl) : '')
  })
  const otpAuthHref = createMemo(() => {
    const keyUrl = tfSetup()?.keyUrl
    return isOtpAuthUrl(keyUrl) ? keyUrl.trim() : undefined
  })

  const resetTfState = (): void => {
    setTfModal(null)
    setTfSetup(null)
    setTfToken('')
    setTfPassword('')
    setRecoveryCodes([])
    setRecoveryAcked(false)
    setRecoveryAckError(false)
    setRecoveryCopied(false)
    setTfError('')
    lastAutoSubmittedToken = ''
  }

  const closeTf = (): void => {
    if (tfModal() === 'recovery' && props.requireRecoveryAck && !recoveryAcked()) {
      setRecoveryAckError(true)
      return
    }
    resetTfState()
  }

  const requestSetup = async (password?: string): Promise<void> => {
    const id = userId()
    if (!id) return
    setTfError('')
    setTfLoading(true)
    try {
      let data: TwoFactorSetup
      if (props.onTwoFactorSetup) {
        data = await props.onTwoFactorSetup(password ? { password } : {})
      } else {
        const res = await http.post<TwoFactorSetup>(`/api/users/${id}/verify-two-factor`, {
          action: 'setup',
          ...(password ? { password } : {}),
        })
        data = ((res as { data?: TwoFactorSetup }).data ?? res) as TwoFactorSetup
      }
      if (!unmounted && userId() === id) setTfSetup(data)
    } catch (err) {
      if (!unmounted) {
        setTfError(
          serverErrorMessage(err) ??
            t('settings.twoFactorUnavailable', undefined, {
              defaultValue: 'Two-factor authentication is not available for this app.',
            }),
        )
      }
    } finally {
      setTfLoading(false)
    }
  }

  const startEnable = async (): Promise<void> => {
    if (!userId()) return
    setTfError('')
    setTfSetup(null)
    setTfToken('')
    setTfPassword('')
    lastAutoSubmittedToken = ''
    setTfModal('enable')
    if (needPasswordOnSetup()) return
    await requestSetup()
  }

  const submitTf = async (
    action: 'enable' | 'disable' | 'regenerate',
    tokenOverride?: string,
  ): Promise<void> => {
    const id = userId()
    const needPassword =
      action === 'disable'
        ? needPasswordOnDisable()
        : action === 'regenerate'
          ? needPasswordOnRegenerate()
          : needPasswordOnEnable()
    const token = (tokenOverride ?? tfToken()).trim()
    if (!id || tfLoading()) return
    if (!token) {
      setTfError(
        t('settings.twoFactorCodeRequired', undefined, {
          defaultValue: 'Enter your authentication code.',
        }),
      )
      return
    }
    if (needPassword && !tfPassword()) {
      setTfError(
        t('settings.currentPasswordRequired', undefined, {
          defaultValue: 'Enter your current password.',
        }),
      )
      return
    }
    setTfError('')
    setTfLoading(true)
    let result: TwoFactorResult | undefined
    try {
      if (action === 'enable' && props.onTwoFactorEnable) {
        result =
          (await props.onTwoFactorEnable({
            token,
            ...(needPassword ? { password: tfPassword() } : {}),
          })) ?? undefined
      } else if (action === 'disable' && props.onTwoFactorDisable) {
        await props.onTwoFactorDisable({
          token,
          ...(needPassword ? { password: tfPassword() } : {}),
        })
      } else if (action === 'regenerate' && props.onTwoFactorRegenerate) {
        result =
          (await props.onTwoFactorRegenerate({
            token,
            ...(needPassword ? { password: tfPassword() } : {}),
          })) ?? undefined
      } else {
        const response = await http.post<TwoFactorResult>(`/api/users/${id}/verify-two-factor`, {
          action,
          token,
          ...(needPassword ? { password: tfPassword() } : {}),
        })
        result = response && 'data' in response ? response.data : response
      }
    } catch (err) {
      setTfError(
        serverErrorMessage(err) ??
          t('settings.twoFactorInvalidCode', undefined, { defaultValue: 'Invalid code' }),
      )
      return
    } finally {
      setTfLoading(false)
    }
    if (unmounted || userId() !== id) return

    const codes = result?.recoveryCodes
    const validCodes =
      (action === 'enable' || action === 'regenerate') && Array.isArray(codes)
        ? [...new Set(codes.filter((code) => typeof code === 'string'))]
        : []
    batch(() => {
      if (action === 'enable' || action === 'disable') {
        setFetchedTwoFactorEnabled(action === 'enable')
      }
      if (validCodes.length > 0) {
        setTfSetup(null)
        setTfToken('')
        setTfPassword('')
        setRecoveryCodes(validCodes)
        setRecoveryAcked(false)
        setRecoveryAckError(false)
        setRecoveryCopied(false)
        setTfError('')
        lastAutoSubmittedToken = ''
        setTfModal('recovery')
      } else {
        resetTfState()
      }
    })
    if (action === 'enable') props.onTwoFactorEnabled?.(result)
    if (action === 'regenerate') props.onTwoFactorRegenerated?.(result)
  }

  const handleChangePassword = async (e: Event): Promise<void> => {
    e.preventDefault()
    if (pwPending() || status() === 'pending') return
    if (!currentPassword()) {
      setPwError(
        t('settings.currentPasswordRequired', undefined, {
          defaultValue: 'Enter your current password.',
        }),
      )
      return
    }
    if (!newPassword()) {
      setPwError(
        t('settings.newPasswordRequired', undefined, {
          defaultValue: 'Enter a new password.',
        }),
      )
      return
    }
    if (props.minPasswordLength && newPassword().length < props.minPasswordLength) {
      setPwError(
        t(
          'settings.passwordMinLength',
          { min: props.minPasswordLength },
          { defaultValue: 'Password must be at least {{min}} characters.' },
        ),
      )
      return
    }
    const code = pwTwoFactorCode().trim()
    if (needsTwoFactorOnPasswordChange() && !code) {
      setPwError(
        t('settings.twoFactorCodeRequired', undefined, {
          defaultValue: 'Enter your authentication code.',
        }),
      )
      return
    }
    setPwError('')
    if (props.onChangePassword || needsTwoFactorOnPasswordChange()) {
      const id = userId()
      if (!props.onChangePassword && !id) return
      setPwPending(true)
      try {
        if (props.onChangePassword) {
          await props.onChangePassword({
            currentPassword: currentPassword(),
            newPassword: newPassword(),
            ...(needsTwoFactorOnPasswordChange() ? { twoFactorCode: code } : {}),
          })
        } else {
          await http.patch(`/api/users/${id}/password`, {
            currentPassword: currentPassword(),
            newPassword: newPassword(),
            twoFactorCode: code,
          })
        }
        setShowModal(false)
        setCurrentPassword('')
        setNewPassword('')
        setPwTwoFactorCode('')
        setPwError('')
        reset?.()
      } catch (err) {
        setPwError(
          serverErrorMessage(err) ??
            t('settings.changePasswordModal.error', undefined, {
              defaultValue: 'Failed to change password.',
            }),
        )
      } finally {
        setPwPending(false)
      }
      return
    }
    try {
      await changePassword(currentPassword(), newPassword())
      setShowModal(false)
      setCurrentPassword('')
      setNewPassword('')
      setPwTwoFactorCode('')
      reset()
    } catch (_error) {
      // Error tracked in hook state — useChangePassword surfaces it via `error`.
    }
  }

  const passwordErrorMessage = (): string => pwError() || (error() ? errorMessage(error(), t) : '')
  const passwordBusy = (): boolean => pwPending() || status() === 'pending'

  return (
    <Show when={Boolean(user()) && !isOauthOnly()}>
      <section
        class={props.className ? cm.cn(props.className) : undefined}
        data-mol-id={props.dataMolId}
      >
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
                <Show
                  when={showRegenerateRecoveryCodes()}
                  fallback={
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setTfError('')
                        setTfToken('')
                        setTfPassword('')
                        lastAutoSubmittedToken = ''
                        setTfModal('disable')
                      }}
                      {...molIdProps('two-factor-disable')}
                    >
                      {t('settings.twoFactorDisable', undefined, { defaultValue: 'Disable' })}
                    </Button>
                  }
                >
                  <Flex align="center" gap="xs">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setTfError('')
                        setTfToken('')
                        setTfPassword('')
                        lastAutoSubmittedToken = ''
                        setTfModal('regenerate')
                      }}
                      {...molIdProps('two-factor-regenerate')}
                    >
                      {t('settings.twoFactorRegenerate', undefined, {
                        defaultValue: 'Regenerate',
                      })}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setTfError('')
                        setTfToken('')
                        setTfPassword('')
                        lastAutoSubmittedToken = ''
                        setTfModal('disable')
                      }}
                      {...molIdProps('two-factor-disable')}
                    >
                      {t('settings.twoFactorDisable', undefined, { defaultValue: 'Disable' })}
                    </Button>
                  </Flex>
                </Show>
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
          setPwTwoFactorCode('')
          setPwError('')
          reset?.()
        }}
        title={t('settings.changePasswordModal.title', undefined, {
          defaultValue: 'Change Password',
        })}
      >
        <Show when={passwordErrorMessage()}>
          <Alert status="error" className={cm.sp('mb', 4)}>
            {passwordErrorMessage()}
          </Alert>
        </Show>
        <form noValidate class={cm.stack(4)} onSubmit={(e) => void handleChangePassword(e)}>
          <div>
            <Input
              id="current-pw"
              label={t('settings.changePasswordModal.currentPassword', undefined, {
                defaultValue: 'Current Password',
              })}
              type="password"
              value={currentPassword()}
              onChange={(e) => setCurrentPassword((e.target as HTMLInputElement).value)}
              autoComplete="current-password"
              required
            />
          </div>
          <div>
            <Input
              id="new-pw"
              label={t('settings.changePasswordModal.newPassword', undefined, {
                defaultValue: 'New Password',
              })}
              type="password"
              value={newPassword()}
              onChange={(e) => setNewPassword((e.target as HTMLInputElement).value)}
              autoComplete="new-password"
              required
            />
          </div>
          <Show when={needsTwoFactorOnPasswordChange()}>
            <div>
              <Input
                id="password-two-factor-code"
                label={t('settings.twoFactorCode', undefined, {
                  defaultValue: 'Authentication code',
                })}
                type="text"
                value={pwTwoFactorCode()}
                onChange={(e) => setPwTwoFactorCode((e.target as HTMLInputElement).value)}
                autoComplete="one-time-code"
                required
                {...molIdProps('password-two-factor-code')}
              />
            </div>
          </Show>
          <Button type="submit" fullWidth loading={passwordBusy()}>
            {passwordBusy()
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
              : tfModal() === 'regenerate'
                ? t('settings.twoFactorRegenerateTitle', undefined, {
                    defaultValue: 'Regenerate recovery codes',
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
          <Show when={tfError()}>
            <Alert status="error" className={cm.sp('mb', 4)}>
              {tfError()}
            </Alert>
          </Show>
          <Show when={tfModal() === 'enable' && needPasswordOnSetup() && !tfSetup()}>
            <form
              noValidate
              class={cm.stack(4)}
              onSubmit={(e) => {
                e.preventDefault()
                if (tfLoading()) return
                if (!tfPassword()) {
                  setTfError(
                    t('settings.currentPasswordRequired', undefined, {
                      defaultValue: 'Enter your current password.',
                    }),
                  )
                  return
                }
                void requestSetup(tfPassword())
              }}
            >
              <div>
                <Input
                  id="tf-setup-password"
                  label={t('settings.twoFactorPassword', undefined, {
                    defaultValue: 'Current password',
                  })}
                  type="password"
                  value={tfPassword()}
                  onChange={(e) => setTfPassword((e.target as HTMLInputElement).value)}
                  autoComplete="current-password"
                  required
                  {...molIdProps('two-factor-setup-password')}
                />
              </div>
              <Button type="submit" fullWidth loading={tfLoading()}>
                {t('settings.continue', undefined, { defaultValue: 'Continue' })}
              </Button>
            </form>
          </Show>
          <Show when={tfModal() === 'enable' && (qrSrc() || tfSetup()?.secret)}>
            <div class={cm.cn(cm.stack(3), cm.sp('mb', 4))}>
              <p class={cm.cn(cm.textSize('sm'), cm.textMuted)}>
                {t('settings.twoFactorScan', undefined, {
                  defaultValue:
                    'Scan this QR code with your authenticator app, then enter the 6-digit code.',
                })}
              </p>
              <Show when={qrSrc()}>
                {(src) => (
                  <Show
                    when={otpAuthHref()}
                    fallback={
                      <img
                        src={src()}
                        alt={t('settings.twoFactorQrAlt', undefined, {
                          defaultValue: 'Two-factor QR code',
                        })}
                        class={cm.cn(cm.mxAuto, cm.maxW('xs'))}
                      />
                    }
                  >
                    {(href) => (
                      <a
                        href={href()}
                        aria-label={t('settings.twoFactorOpenAuthenticator', undefined, {
                          defaultValue: 'Open in authenticator app',
                        })}
                        data-mol-id="two-factor-qr-link"
                      >
                        <img
                          src={src()}
                          alt={t('settings.twoFactorQrAlt', undefined, {
                            defaultValue: 'Two-factor QR code',
                          })}
                          class={cm.cn(cm.mxAuto, cm.maxW('xs'))}
                        />
                      </a>
                    )}
                  </Show>
                )}
              </Show>
              <Show when={tfSetup()?.secret}>
                <p class={cm.cn(cm.textSize('xs'), cm.textSubtle, cm.settingsPanelTwoFactorSecret)}>
                  {tfSetup()?.secret}
                </p>
              </Show>
            </div>
          </Show>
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
              <Flex align="center" gap="sm" wrap="wrap">
                <Button
                  variant="outline"
                  size="sm"
                  {...molIdProps('two-factor-recovery-copy')}
                  onClick={() => {
                    const text = recoveryCodes().join('\n')
                    void navigator.clipboard
                      ?.writeText(text)
                      .then(() => setRecoveryCopied(true))
                      .catch((_err) => {
                        // Clipboard unavailable in restricted context.
                      })
                  }}
                >
                  {recoveryCopied()
                    ? t('settings.copied', undefined, { defaultValue: 'Copied' })
                    : t('settings.copyCodes', undefined, { defaultValue: 'Copy codes' })}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  {...molIdProps('two-factor-recovery-download')}
                  onClick={() =>
                    triggerTextDownload(
                      props.recoveryCodesFilename ?? 'recovery-codes.txt',
                      `${recoveryCodes().join('\n')}\n`,
                    )
                  }
                >
                  {t('settings.downloadCodes', undefined, { defaultValue: 'Download' })}
                </Button>
              </Flex>
              <Show when={props.requireRecoveryAck}>
                <Checkbox
                  id="two-factor-recovery-ack"
                  checked={recoveryAcked()}
                  onCheckedChange={(checked) => {
                    setRecoveryAcked(checked)
                    if (checked) setRecoveryAckError(false)
                  }}
                  label={t('settings.twoFactorRecoveryAck', undefined, {
                    defaultValue: 'I have saved these recovery codes in a safe place',
                  })}
                  {...molIdProps('two-factor-recovery-ack')}
                />
                <Show when={recoveryAckError()}>
                  <p
                    role="alert"
                    class={cm.cn(cm.textSize('xs'), cm.textError)}
                    {...molIdProps('two-factor-recovery-ack-error')}
                  >
                    {t('settings.twoFactorRecoveryAckRequired', undefined, {
                      defaultValue:
                        'Please confirm that you have saved your recovery codes before closing.',
                    })}
                  </p>
                </Show>
              </Show>
              <Button fullWidth onClick={closeTf} {...molIdProps('two-factor-recovery-done')}>
                {t('settings.done', undefined, { defaultValue: 'Done' })}
              </Button>
            </div>
          </Show>
          <Show
            when={
              tfModal() === 'disable' ||
              tfModal() === 'regenerate' ||
              (tfModal() === 'enable' && tfSetup())
            }
          >
            <form
              noValidate
              class={cm.stack(4)}
              onSubmit={(e) => {
                e.preventDefault()
                void submitTf(
                  tfModal() === 'disable'
                    ? 'disable'
                    : tfModal() === 'regenerate'
                      ? 'regenerate'
                      : 'enable',
                )
              }}
            >
              <div>
                <Input
                  id="tf-token"
                  label={t('settings.twoFactorCode', undefined, {
                    defaultValue: 'Authentication code',
                  })}
                  type="text"
                  value={tfToken()}
                  onChange={(e) => {
                    const next = (e.target as HTMLInputElement).value
                    setTfToken(next)
                    const trimmed = next.trim()
                    if (!/^\d{6}$/.test(trimmed)) {
                      lastAutoSubmittedToken = ''
                      return
                    }
                    if (
                      props.autoSubmitTwoFactorCode &&
                      !tfLoading() &&
                      (!needPasswordForActiveModal() || tfPassword().length > 0) &&
                      lastAutoSubmittedToken !== trimmed
                    ) {
                      lastAutoSubmittedToken = trimmed
                      void submitTf(
                        tfModal() === 'disable'
                          ? 'disable'
                          : tfModal() === 'regenerate'
                            ? 'regenerate'
                            : 'enable',
                        trimmed,
                      )
                    }
                  }}
                  autoComplete="one-time-code"
                  required
                />
              </div>
              <Show when={needPasswordForActiveModal()}>
                <div>
                  <Input
                    id="tf-password"
                    label={t('settings.twoFactorPassword', undefined, {
                      defaultValue: 'Current password',
                    })}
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
                  : tfModal() === 'regenerate'
                    ? t('settings.twoFactorRegenerate', undefined, { defaultValue: 'Regenerate' })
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
