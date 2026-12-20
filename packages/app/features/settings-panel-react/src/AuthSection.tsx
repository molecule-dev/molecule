import type { JSX, ReactNode } from 'react'
import { useEffect, useRef, useState } from 'react'

import type { UserProfile } from '@molecule/app-auth'
import { serverErrorMessage } from '@molecule/app-http'
import { useAuth, useChangePassword, useHttpClient, useTranslation } from '@molecule/app-react'
import { getClassMap, type KitEvent } from '@molecule/app-ui'
import { Alert, Button, Checkbox, Flex, Input, Modal } from '@molecule/app-ui-react'
import { Anchor, Box, FormArea, Image, Text } from '@molecule/app-ui-react/elements'

import { buildQrSvgDataUrl, isOtpAuthUrl } from './qr.js'
import { SettingsSection, type SettingsSectionCollapsibleProps } from './SettingsSection.js'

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

/** Reads the value supplied by the input in either renderer. */
function inputValue(event: KitEvent): string {
  const target = event.target
  return target && 'value' in target && typeof target.value === 'string' ? target.value : ''
}

/** Downloads plain text to the user's device when running in a browser DOM. */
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
export interface AuthSectionProps extends SettingsSectionCollapsibleProps {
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
  /** Receives the server's response body after successful enrollment. */
  onTwoFactorEnabled?: (result: unknown) => void
  /** Receives the server's response body after successful recovery-code regeneration. */
  onTwoFactorRegenerated?: (result: unknown) => void
  /** Optional `data-mol-id` attribute applied to the root section element. */
  dataMolId?: string
  /** Additional content displayed after the authentication controls. */
  children?: ReactNode
  /** Classes applied to the section. */
  className?: string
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
 * @returns The section, or null for an OAuth-only user.
 */
export function AuthSection({
  twoFactor = true,
  twoFactorEnabled: controlledTwoFactorEnabled,
  requirePasswordForTwoFactor = false,
  requirePasswordForTwoFactorEnable,
  requirePasswordForTwoFactorDisable,
  requirePasswordForTwoFactorRegenerate,
  requirePasswordForTwoFactorSetup = true,
  allowRegenerateRecoveryCodes,
  autoSubmitTwoFactorCode = false,
  minPasswordLength,
  requireRecoveryAck = false,
  recoveryCodesFilename = 'recovery-codes.txt',
  requireTwoFactorOnPasswordChange = false,
  onChangePassword,
  onTwoFactorSetup,
  onTwoFactorEnable,
  onTwoFactorDisable,
  onTwoFactorRegenerate,
  onTwoFactorEnabled,
  onTwoFactorRegenerated,
  dataMolId,
  children,
  className,
  variant,
  collapsible,
  defaultOpen,
  open,
  onOpenChange,
  summary,
}: AuthSectionProps = {}): JSX.Element | null {
  const cm = getClassMap()
  const { t } = useTranslation()
  const { user } = useAuth<UserProfile>()
  const http = useHttpClient()
  const { status, error, changePassword, reset } = useChangePassword()

  const [showModal, setShowModal] = useState(false)
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [pwTwoFactorCode, setPwTwoFactorCode] = useState('')
  const [pwPending, setPwPending] = useState(false)
  const [pwError, setPwError] = useState('')

  const userId = user?.id
  const isOauthOnly = Boolean(user?.oauthServer)
  const [fetchedTwoFactorEnabled, setFetchedTwoFactorEnabled] = useState(false)
  const twoFactorEnabled =
    controlledTwoFactorEnabled !== undefined ? controlledTwoFactorEnabled : fetchedTwoFactorEnabled
  const [tfModal, setTfModal] = useState<null | 'enable' | 'disable' | 'regenerate' | 'recovery'>(
    null,
  )
  const [tfSetup, setTfSetup] = useState<TwoFactorSetup | null>(null)
  const [tfToken, setTfToken] = useState('')
  const [tfPassword, setTfPassword] = useState('')
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([])
  const [recoveryAcked, setRecoveryAcked] = useState(false)
  const [recoveryAckError, setRecoveryAckError] = useState(false)
  const [recoveryCopied, setRecoveryCopied] = useState(false)
  const [tfLoading, setTfLoading] = useState(false)
  const [tfError, setTfError] = useState('')
  const lastAutoSubmittedToken = useRef('')

  // Read the persisted 2FA status from /users/me on mount (authenticated non-OAuth users only).
  useEffect(() => {
    if (!twoFactor || controlledTwoFactorEnabled !== undefined || !userId || isOauthOnly) return
    let cancelled = false
    http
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
    return () => {
      cancelled = true
    }
  }, [http, twoFactor, controlledTwoFactorEnabled, userId, isOauthOnly])

  // Signed-out and OAuth-only users skip this section entirely.
  if (!user || isOauthOnly) return null

  const needsTwoFactorOnPasswordChange =
    requireTwoFactorOnPasswordChange === true ||
    (requireTwoFactorOnPasswordChange === 'when-enabled' && twoFactorEnabled)
  const needPasswordOnEnable = requirePasswordForTwoFactorEnable ?? requirePasswordForTwoFactor
  const needPasswordOnDisable = requirePasswordForTwoFactorDisable ?? true
  const needPasswordOnRegenerate = requirePasswordForTwoFactorRegenerate ?? needPasswordOnDisable
  const showRegenerateRecoveryCodes = allowRegenerateRecoveryCodes ?? Boolean(onTwoFactorRegenerate)
  const needPasswordForActiveModal =
    tfModal === 'disable'
      ? needPasswordOnDisable
      : tfModal === 'regenerate'
        ? needPasswordOnRegenerate
        : needPasswordOnEnable
  const qrSrc = tfSetup?.QRImageUrl || (tfSetup?.keyUrl ? buildQrSvgDataUrl(tfSetup.keyUrl) : '')
  const otpAuthHref = isOtpAuthUrl(tfSetup?.keyUrl) ? tfSetup.keyUrl.trim() : undefined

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
    lastAutoSubmittedToken.current = ''
  }

  const closeTf = (): void => {
    if (tfModal === 'recovery' && requireRecoveryAck && !recoveryAcked) {
      setRecoveryAckError(true)
      return
    }
    resetTfState()
  }

  const requestSetup = async (password?: string): Promise<void> => {
    if (!userId) return
    setTfError('')
    setTfLoading(true)
    try {
      let data: TwoFactorSetup
      if (onTwoFactorSetup) {
        data = await onTwoFactorSetup(password ? { password } : {})
      } else {
        const res = await http.post<TwoFactorSetup>(`/api/users/${userId}/verify-two-factor`, {
          action: 'setup',
          ...(password ? { password } : {}),
        })
        data = ((res as { data?: TwoFactorSetup }).data ?? res) as TwoFactorSetup
      }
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

  const startEnable = async (): Promise<void> => {
    if (!userId) return
    setTfError('')
    setTfSetup(null)
    setTfToken('')
    setTfPassword('')
    lastAutoSubmittedToken.current = ''
    setTfModal('enable')
    if (requirePasswordForTwoFactorSetup) return
    await requestSetup()
  }

  const submitTf = async (
    action: 'enable' | 'disable' | 'regenerate',
    tokenOverride?: string,
  ): Promise<void> => {
    const needPassword =
      action === 'disable'
        ? needPasswordOnDisable
        : action === 'regenerate'
          ? needPasswordOnRegenerate
          : needPasswordOnEnable
    const token = (tokenOverride ?? tfToken).trim()
    if (!userId || tfLoading) return
    if (!token) {
      setTfError(
        t('settings.twoFactorCodeRequired', undefined, {
          defaultValue: 'Enter your authentication code.',
        }),
      )
      return
    }
    if (needPassword && !tfPassword) {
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
      if (action === 'enable' && onTwoFactorEnable) {
        result =
          (await onTwoFactorEnable({
            token,
            ...(needPassword ? { password: tfPassword } : {}),
          })) ?? undefined
      } else if (action === 'disable' && onTwoFactorDisable) {
        await onTwoFactorDisable({
          token,
          ...(needPassword ? { password: tfPassword } : {}),
        })
      } else if (action === 'regenerate' && onTwoFactorRegenerate) {
        result =
          (await onTwoFactorRegenerate({
            token,
            ...(needPassword ? { password: tfPassword } : {}),
          })) ?? undefined
      } else {
        const response = await http.post<TwoFactorResult>(
          `/api/users/${userId}/verify-two-factor`,
          {
            action,
            token,
            ...(needPassword ? { password: tfPassword } : {}),
          },
        )
        result = response && 'data' in response ? response.data : response
      }
      if (action === 'enable' || action === 'disable') {
        setFetchedTwoFactorEnabled(action === 'enable')
      }
      resetTfState()
      if (
        (action === 'enable' || action === 'regenerate') &&
        Array.isArray(result?.recoveryCodes)
      ) {
        const codes = [...new Set(result.recoveryCodes.filter((code) => typeof code === 'string'))]
        if (codes.length) {
          setRecoveryCodes(codes)
          setTfModal('recovery')
        }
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
    if (action === 'enable') onTwoFactorEnabled?.(result)
    if (action === 'regenerate') onTwoFactorRegenerated?.(result)
  }

  const handleChangePassword = async (e: KitEvent): Promise<void> => {
    e.preventDefault()
    if (pwPending || status === 'pending') return
    if (!currentPassword) {
      setPwError(
        t('settings.currentPasswordRequired', undefined, {
          defaultValue: 'Enter your current password.',
        }),
      )
      return
    }
    if (!newPassword) {
      setPwError(
        t('settings.newPasswordRequired', undefined, {
          defaultValue: 'Enter a new password.',
        }),
      )
      return
    }
    if (minPasswordLength && newPassword.length < minPasswordLength) {
      setPwError(
        t(
          'settings.passwordMinLength',
          { min: minPasswordLength },
          { defaultValue: 'Password must be at least {{min}} characters.' },
        ),
      )
      return
    }
    const code = pwTwoFactorCode.trim()
    if (needsTwoFactorOnPasswordChange && !code) {
      setPwError(
        t('settings.twoFactorCodeRequired', undefined, {
          defaultValue: 'Enter your authentication code.',
        }),
      )
      return
    }
    setPwError('')
    if (onChangePassword || needsTwoFactorOnPasswordChange) {
      if (!onChangePassword && !userId) return
      setPwPending(true)
      try {
        if (onChangePassword) {
          await onChangePassword({
            currentPassword,
            newPassword,
            ...(needsTwoFactorOnPasswordChange ? { twoFactorCode: code } : {}),
          })
        } else {
          await http.patch(`/api/users/${userId}/password`, {
            currentPassword,
            newPassword,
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
      await changePassword(currentPassword, newPassword)
      setShowModal(false)
      setCurrentPassword('')
      setNewPassword('')
      setPwTwoFactorCode('')
      reset()
    } catch (_error) {
      // Error tracked in hook state — useChangePassword surfaces it via `error`.
    }
  }

  const passwordErrorMessage =
    pwError ||
    (error
      ? error.message ||
        t('settings.changePasswordModal.error', undefined, {
          defaultValue: 'Failed to change password.',
        })
      : '')
  const passwordBusy = pwPending || status === 'pending'

  const autoSummary =
    summary ??
    (twoFactor
      ? twoFactorEnabled
        ? t('settings.twoFactorOn', undefined, { defaultValue: 'On' })
        : t('status.off', undefined, { defaultValue: 'Off' })
      : undefined)

  return (
    <>
      <SettingsSection
        title={t('settings.authentication', undefined, { defaultValue: 'Authentication' })}
        className={className}
        dataMolId={dataMolId}
        variant={variant}
        collapsible={collapsible}
        defaultOpen={defaultOpen}
        open={open}
        onOpenChange={onOpenChange}
        summary={autoSummary}
      >
        <Box as="div" className={cm.stack(3)}>
          <Button variant="outline" size="sm" onClick={() => setShowModal(true)}>
            {t('settings.changePassword', undefined, { defaultValue: 'Change password' })}
          </Button>
          {twoFactor && (
            <Box as="div" className={cm.stack(2)}>
              <Flex align="center" justify="between" gap="sm">
                <Text as="span" className={cm.textSize('sm')}>
                  {t('settings.twoFactor', undefined, {
                    defaultValue: 'Two-factor authentication',
                  })}
                </Text>
                {twoFactorEnabled ? (
                  <Text as="span" className={cm.cn(cm.textSize('xs'), cm.textSubtle, cm.shrink0)}>
                    {t('settings.twoFactorOn', undefined, { defaultValue: 'On' })}
                  </Text>
                ) : null}
              </Flex>
              <Flex align="center" wrap="wrap" gap="sm">
                {twoFactorEnabled ? (
                  <>
                    {showRegenerateRecoveryCodes ? (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setTfError('')
                          setTfToken('')
                          setTfPassword('')
                          lastAutoSubmittedToken.current = ''
                          setTfModal('regenerate')
                        }}
                        data-mol-id="two-factor-regenerate"
                      >
                        {t('settings.twoFactorRegenerate', undefined, {
                          defaultValue: 'Regenerate',
                        })}
                      </Button>
                    ) : null}
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setTfError('')
                        setTfToken('')
                        setTfPassword('')
                        lastAutoSubmittedToken.current = ''
                        setTfModal('disable')
                      }}
                      data-mol-id="two-factor-disable"
                    >
                      {t('settings.twoFactorDisable', undefined, { defaultValue: 'Disable' })}
                    </Button>
                  </>
                ) : (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={startEnable}
                    data-mol-id="two-factor-enable"
                  >
                    {t('settings.twoFactorEnable', undefined, { defaultValue: 'Enable' })}
                  </Button>
                )}
              </Flex>
            </Box>
          )}
        </Box>
        {children}
      </SettingsSection>

      <Modal
        open={showModal}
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
        {passwordErrorMessage && (
          <Alert status="error" className={cm.sp('mb', 4)}>
            {passwordErrorMessage}
          </Alert>
        )}
        <FormArea as="form" noValidate onSubmit={handleChangePassword} className={cm.stack(4)}>
          <Box as="div">
            <Input
              id="current-pw"
              label={t('settings.changePasswordModal.currentPassword', undefined, {
                defaultValue: 'Current Password',
              })}
              type="password"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(inputValue(e))}
              autoComplete="current-password"
              required
            />
          </Box>
          <Box as="div">
            <Input
              id="new-pw"
              label={t('settings.changePasswordModal.newPassword', undefined, {
                defaultValue: 'New Password',
              })}
              type="password"
              value={newPassword}
              onChange={(e) => setNewPassword(inputValue(e))}
              autoComplete="new-password"
              required
            />
          </Box>
          {needsTwoFactorOnPasswordChange && (
            <Box as="div">
              <Input
                id="password-two-factor-code"
                label={t('settings.twoFactorCode', undefined, {
                  defaultValue: 'Authentication code',
                })}
                type="text"
                value={pwTwoFactorCode}
                onChange={(e) => setPwTwoFactorCode(inputValue(e))}
                autoComplete="one-time-code"
                required
                data-mol-id="password-two-factor-code"
              />
            </Box>
          )}
          <Button type="submit" fullWidth loading={passwordBusy}>
            {passwordBusy
              ? t('settings.changePasswordModal.changing', undefined, {
                  defaultValue: 'Changing...',
                })
              : t('settings.changePassword', undefined, { defaultValue: 'Change password' })}
          </Button>
        </FormArea>
      </Modal>

      {twoFactor && (
        <Modal
          open={tfModal !== null}
          onClose={closeTf}
          title={
            tfModal === 'recovery'
              ? t('settings.twoFactorRecoveryCodesTitle', undefined, {
                  defaultValue: 'Recovery codes',
                })
              : tfModal === 'regenerate'
                ? t('settings.twoFactorRegenerateTitle', undefined, {
                    defaultValue: 'Regenerate recovery codes',
                  })
                : tfModal === 'disable'
                  ? t('settings.twoFactorDisableTitle', undefined, {
                      defaultValue: 'Disable two-factor authentication',
                    })
                  : t('settings.twoFactorEnableTitle', undefined, {
                      defaultValue: 'Enable two-factor authentication',
                    })
          }
        >
          {tfError && (
            <Alert status="error" className={cm.sp('mb', 4)}>
              {tfError}
            </Alert>
          )}
          {tfModal === 'enable' && requirePasswordForTwoFactorSetup && !tfSetup && (
            <FormArea
              as="form"
              noValidate
              onSubmit={(e) => {
                e.preventDefault()
                if (tfLoading) return
                if (!tfPassword) {
                  setTfError(
                    t('settings.currentPasswordRequired', undefined, {
                      defaultValue: 'Enter your current password.',
                    }),
                  )
                  return
                }
                void requestSetup(tfPassword)
              }}
              className={cm.stack(4)}
            >
              <Box as="div">
                <Input
                  id="tf-setup-password"
                  label={t('settings.twoFactorPassword', undefined, {
                    defaultValue: 'Current password',
                  })}
                  type="password"
                  value={tfPassword}
                  onChange={(e) => setTfPassword(inputValue(e))}
                  autoComplete="current-password"
                  required
                  data-mol-id="two-factor-setup-password"
                />
              </Box>
              <Button type="submit" fullWidth loading={tfLoading}>
                {t('settings.continue', undefined, { defaultValue: 'Continue' })}
              </Button>
            </FormArea>
          )}
          {tfModal === 'enable' && (qrSrc || tfSetup?.secret) ? (
            <Box as="div" className={cm.cn(cm.stack(3), cm.sp('mb', 4))}>
              <Text as="p" className={cm.cn(cm.textSize('sm'), cm.textMuted)}>
                {t('settings.twoFactorScan', undefined, {
                  defaultValue:
                    'Scan this QR code with your authenticator app, then enter the 6-digit code.',
                })}
              </Text>
              {qrSrc ? (
                otpAuthHref ? (
                  <Anchor
                    href={otpAuthHref}
                    aria-label={t('settings.twoFactorOpenAuthenticator', undefined, {
                      defaultValue: 'Open in authenticator app',
                    })}
                    data-mol-id="two-factor-qr-link"
                  >
                    <Image
                      src={qrSrc}
                      alt={t('settings.twoFactorQrAlt', undefined, {
                        defaultValue: 'Two-factor QR code',
                      })}
                      className={cm.cn(cm.mxAuto, cm.maxW('xs'))}
                    />
                  </Anchor>
                ) : (
                  <Image
                    src={qrSrc}
                    alt={t('settings.twoFactorQrAlt', undefined, {
                      defaultValue: 'Two-factor QR code',
                    })}
                    className={cm.cn(cm.mxAuto, cm.maxW('xs'))}
                  />
                )
              ) : null}
              {tfSetup?.secret ? (
                <Text
                  as="p"
                  className={cm.cn(
                    cm.textSize('xs'),
                    cm.textSubtle,
                    cm.settingsPanelTwoFactorSecret,
                  )}
                >
                  {tfSetup.secret}
                </Text>
              ) : null}
            </Box>
          ) : null}
          {tfModal === 'recovery' && (
            <Box as="div" className={cm.stack(4)}>
              <Text as="p" className={cm.cn(cm.textSize('sm'), cm.textMuted)}>
                {t('settings.twoFactorRecoveryCodes', undefined, {
                  defaultValue:
                    'Save these recovery codes somewhere safe. Each code can be used once.',
                })}
              </Text>
              <Box as="ul" role="list" className={cm.stack(1)}>
                {recoveryCodes.map((code) => (
                  <Box as="li" key={code}>
                    <Text as="code" className={cm.textSize('sm')}>
                      {code}
                    </Text>
                  </Box>
                ))}
              </Box>
              <Flex align="center" gap="sm" wrap="wrap">
                <Button
                  variant="outline"
                  size="sm"
                  data-mol-id="two-factor-recovery-copy"
                  onClick={() => {
                    const text = recoveryCodes.join('\n')
                    void navigator.clipboard
                      ?.writeText(text)
                      .then(() => setRecoveryCopied(true))
                      .catch((_err) => {
                        // Clipboard unavailable in restricted context.
                      })
                  }}
                >
                  {recoveryCopied
                    ? t('settings.copied', undefined, { defaultValue: 'Copied' })
                    : t('settings.copyCodes', undefined, { defaultValue: 'Copy codes' })}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  data-mol-id="two-factor-recovery-download"
                  onClick={() =>
                    triggerTextDownload(recoveryCodesFilename, `${recoveryCodes.join('\n')}\n`)
                  }
                >
                  {t('settings.downloadCodes', undefined, { defaultValue: 'Download' })}
                </Button>
              </Flex>
              {requireRecoveryAck && (
                <>
                  <Checkbox
                    id="two-factor-recovery-ack"
                    checked={recoveryAcked}
                    onCheckedChange={(checked) => {
                      setRecoveryAcked(checked)
                      if (checked) setRecoveryAckError(false)
                    }}
                    label={t('settings.twoFactorRecoveryAck', undefined, {
                      defaultValue: 'I have saved these recovery codes in a safe place',
                    })}
                    data-mol-id="two-factor-recovery-ack"
                  />
                  {recoveryAckError && (
                    <Text
                      as="p"
                      role="alert"
                      className={cm.cn(cm.textSize('xs'), cm.textError)}
                      data-mol-id="two-factor-recovery-ack-error"
                    >
                      {t('settings.twoFactorRecoveryAckRequired', undefined, {
                        defaultValue:
                          'Please confirm that you have saved your recovery codes before closing.',
                      })}
                    </Text>
                  )}
                </>
              )}
              <Button fullWidth onClick={closeTf} data-mol-id="two-factor-recovery-done">
                {t('settings.done', undefined, { defaultValue: 'Done' })}
              </Button>
            </Box>
          )}
          {(tfModal === 'disable' ||
            tfModal === 'regenerate' ||
            (tfModal === 'enable' && tfSetup)) && (
            <FormArea
              as="form"
              noValidate
              onSubmit={(e) => {
                e.preventDefault()
                void submitTf(
                  tfModal === 'disable'
                    ? 'disable'
                    : tfModal === 'regenerate'
                      ? 'regenerate'
                      : 'enable',
                )
              }}
              className={cm.stack(4)}
            >
              <Box as="div">
                <Input
                  id="tf-token"
                  label={t('settings.twoFactorCode', undefined, {
                    defaultValue: 'Authentication code',
                  })}
                  type="text"
                  value={tfToken}
                  onChange={(e) => {
                    const next = inputValue(e)
                    setTfToken(next)
                    const trimmed = next.trim()
                    if (!/^\d{6}$/.test(trimmed)) {
                      lastAutoSubmittedToken.current = ''
                      return
                    }
                    if (
                      autoSubmitTwoFactorCode &&
                      !tfLoading &&
                      (!needPasswordForActiveModal || tfPassword.length > 0) &&
                      lastAutoSubmittedToken.current !== trimmed
                    ) {
                      lastAutoSubmittedToken.current = trimmed
                      void submitTf(
                        tfModal === 'disable'
                          ? 'disable'
                          : tfModal === 'regenerate'
                            ? 'regenerate'
                            : 'enable',
                        trimmed,
                      )
                    }
                  }}
                  autoComplete="one-time-code"
                  required
                />
              </Box>
              {needPasswordForActiveModal && (
                <Box as="div">
                  <Input
                    id="tf-password"
                    label={t('settings.twoFactorPassword', undefined, {
                      defaultValue: 'Current password',
                    })}
                    type="password"
                    value={tfPassword}
                    onChange={(e) => setTfPassword(inputValue(e))}
                    autoComplete="current-password"
                    required
                    data-mol-id="two-factor-password"
                  />
                </Box>
              )}
              <Button
                type="submit"
                color={tfModal === 'disable' ? 'error' : undefined}
                fullWidth
                loading={tfLoading}
              >
                {tfModal === 'disable'
                  ? t('settings.twoFactorDisable', undefined, { defaultValue: 'Disable' })
                  : tfModal === 'regenerate'
                    ? t('settings.twoFactorRegenerate', undefined, { defaultValue: 'Regenerate' })
                    : t('settings.twoFactorVerify', undefined, { defaultValue: 'Verify & enable' })}
              </Button>
            </FormArea>
          )}
        </Modal>
      )}
    </>
  )
}
