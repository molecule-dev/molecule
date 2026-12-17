<!--
  AuthSection: change password (modal) + two-factor (TOTP) setup.

  Two-factor uses the real enrollment flow against the user resource's
  `POST /users/:id/verify-two-factor` endpoint (`@molecule/api-two-factor`):
  - Enable → `{action:'setup'}` returns a QR code + secret to scan into an
    authenticator app → user enters the 6-digit code → `{action:'enable', token}`.
  - Disable → user enters a current code → `{action:'disable', token}`.
  The current status is read from `/users/me` unless controlled via
  `twoFactorEnabled`.

  Auto-hides for OAuth-only users (`user.oauthServer` truthy) since password
  / 2FA wouldn't apply. Pass `twoFactor={false}` when the app's API has no
  two-factor provider: it then serves no `verify-two-factor` route, so the
  section shows only the password change and reads no 2FA status.
-->
<script lang="ts">
  import type { UserProfile } from '@molecule/app-auth'
  import { serverErrorMessage } from '@molecule/app-http'
  import { useAuth, useChangePassword, useHttpClient, useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'
  import { Alert, Button, Checkbox, Flex, Input, Modal } from '@molecule/app-ui-svelte'

  import { buildQrSvgDataUrl, isOtpAuthUrl } from './qr.js'
  import type { AuthSectionProps, TwoFactorResult, TwoFactorSetup } from './types.js'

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

  const {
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
  }: AuthSectionProps = $props()

  const cm = $derived(getClassMap())
  const { t } = useTranslation()
  const { user } = useAuth<UserProfile>()
  const http = useHttpClient()
  const { status, error, changePassword, reset } = useChangePassword()

  let showModal = $state(false)
  let currentPassword = $state('')
  let newPassword = $state('')
  let pwTwoFactorCode = $state('')
  let pwPending = $state(false)
  let pwError = $state('')

  const userId = $derived($user?.id)
  const isOauthOnly = $derived(Boolean($user?.oauthServer))
  let fetchedTwoFactorEnabled = $state(false)
  const twoFactorEnabled = $derived(
    controlledTwoFactorEnabled !== undefined ? controlledTwoFactorEnabled : fetchedTwoFactorEnabled,
  )
  let tfModal = $state<null | 'enable' | 'disable' | 'regenerate' | 'recovery'>(null)
  let tfSetup = $state<TwoFactorSetup | null>(null)
  let tfToken = $state('')
  let tfPassword = $state('')
  let recoveryCodes = $state<string[]>([])
  let recoveryAcked = $state(false)
  let recoveryAckError = $state(false)
  let recoveryCopied = $state(false)
  let tfLoading = $state(false)
  let tfError = $state('')
  let lastAutoSubmittedToken = ''

  // Read the persisted 2FA status from /users/me on mount (authenticated non-OAuth users only).
  $effect(() => {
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
        fetchedTwoFactorEnabled = Boolean(u?.twoFactorEnabled)
      })
      .catch((_error) => {
        /* status read is best-effort; defaults to disabled */
      })
    return () => {
      cancelled = true
    }
  })

  const needsTwoFactorOnPasswordChange = $derived(
    requireTwoFactorOnPasswordChange === true ||
      (requireTwoFactorOnPasswordChange === 'when-enabled' && twoFactorEnabled),
  )
  const needPasswordOnEnable = $derived(
    requirePasswordForTwoFactorEnable ?? requirePasswordForTwoFactor,
  )
  const needPasswordOnDisable = $derived(requirePasswordForTwoFactorDisable ?? true)
  const needPasswordOnRegenerate = $derived(
    requirePasswordForTwoFactorRegenerate ?? needPasswordOnDisable,
  )
  const showRegenerateRecoveryCodes = $derived(
    allowRegenerateRecoveryCodes ?? Boolean(onTwoFactorRegenerate),
  )
  const needPasswordForActiveModal = $derived(
    tfModal === 'disable'
      ? needPasswordOnDisable
      : tfModal === 'regenerate'
        ? needPasswordOnRegenerate
        : needPasswordOnEnable,
  )
  const qrSrc = $derived(
    tfSetup?.QRImageUrl || (tfSetup?.keyUrl ? buildQrSvgDataUrl(tfSetup.keyUrl) : ''),
  )
  const otpAuthHref = $derived(isOtpAuthUrl(tfSetup?.keyUrl) ? tfSetup.keyUrl.trim() : undefined)

  const passwordErrorMessage = $derived(
    pwError ||
      ($error
        ? $error.message ||
          t('settings.changePasswordModal.error', undefined, {
            defaultValue: 'Failed to change password.',
          })
        : ''),
  )
  const passwordBusy = $derived(pwPending || $status === 'pending')

  const resetTfState = (): void => {
    tfModal = null
    tfSetup = null
    tfToken = ''
    tfPassword = ''
    recoveryCodes = []
    recoveryAcked = false
    recoveryAckError = false
    recoveryCopied = false
    tfError = ''
    lastAutoSubmittedToken = ''
  }

  const closeTf = (): void => {
    if (tfModal === 'recovery' && requireRecoveryAck && !recoveryAcked) {
      recoveryAckError = true
      return
    }
    resetTfState()
  }

  const requestSetup = async (password?: string): Promise<void> => {
    if (!userId) return
    tfError = ''
    tfLoading = true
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
      tfSetup = data
    } catch (err) {
      tfError =
        serverErrorMessage(err) ??
        t('settings.twoFactorUnavailable', undefined, {
          defaultValue: 'Two-factor authentication is not available for this app.',
        })
    } finally {
      tfLoading = false
    }
  }

  const startEnable = async (): Promise<void> => {
    if (!userId) return
    tfError = ''
    tfSetup = null
    tfToken = ''
    tfPassword = ''
    lastAutoSubmittedToken = ''
    tfModal = 'enable'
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
      tfError = t('settings.twoFactorCodeRequired', undefined, {
        defaultValue: 'Enter your authentication code.',
      })
      return
    }
    if (needPassword && !tfPassword) {
      tfError = t('settings.currentPasswordRequired', undefined, {
        defaultValue: 'Enter your current password.',
      })
      return
    }
    tfError = ''
    tfLoading = true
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
        fetchedTwoFactorEnabled = action === 'enable'
      }
      resetTfState()
      if (
        (action === 'enable' || action === 'regenerate') &&
        Array.isArray(result?.recoveryCodes)
      ) {
        const codes = [...new Set(result.recoveryCodes.filter((code) => typeof code === 'string'))]
        if (codes.length) {
          recoveryCodes = codes
          tfModal = 'recovery'
        }
      }
    } catch (err) {
      tfError =
        serverErrorMessage(err) ??
        t('settings.twoFactorInvalidCode', undefined, { defaultValue: 'Invalid code' })
      return
    } finally {
      tfLoading = false
    }
    if (action === 'enable') onTwoFactorEnabled?.(result)
    if (action === 'regenerate') onTwoFactorRegenerated?.(result)
  }

  const handleChangePassword = async (e: { preventDefault: () => void }): Promise<void> => {
    e.preventDefault()
    if (pwPending || $status === 'pending') return
    if (!currentPassword) {
      pwError = t('settings.currentPasswordRequired', undefined, {
        defaultValue: 'Enter your current password.',
      })
      return
    }
    if (!newPassword) {
      pwError = t('settings.newPasswordRequired', undefined, {
        defaultValue: 'Enter a new password.',
      })
      return
    }
    if (minPasswordLength && newPassword.length < minPasswordLength) {
      pwError = t(
        'settings.passwordMinLength',
        { min: minPasswordLength },
        { defaultValue: 'Password must be at least {{min}} characters.' },
      )
      return
    }
    const code = pwTwoFactorCode.trim()
    if (needsTwoFactorOnPasswordChange && !code) {
      pwError = t('settings.twoFactorCodeRequired', undefined, {
        defaultValue: 'Enter your authentication code.',
      })
      return
    }
    pwError = ''
    if (onChangePassword || needsTwoFactorOnPasswordChange) {
      if (!onChangePassword && !userId) return
      pwPending = true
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
        showModal = false
        currentPassword = ''
        newPassword = ''
        pwTwoFactorCode = ''
        pwError = ''
        reset?.()
      } catch (err) {
        pwError =
          serverErrorMessage(err) ??
          t('settings.changePasswordModal.error', undefined, {
            defaultValue: 'Failed to change password.',
          })
      } finally {
        pwPending = false
      }
      return
    }
    try {
      await changePassword(currentPassword, newPassword)
      showModal = false
      currentPassword = ''
      newPassword = ''
      pwTwoFactorCode = ''
      reset()
    } catch (_error) {
      // Error tracked in hook state — useChangePassword surfaces it via `error`.
    }
  }
</script>

{#if $user && !isOauthOnly}
  <section class={cm.cn(className) || undefined} data-mol-id={dataMolId}>
    <h3 class={cm.cn(cm.sectionHeading, cm.sp('mb', 3))}>
      {t('settings.authentication', undefined, { defaultValue: 'Authentication' })}
    </h3>
    <div class={cm.stack(3)}>
      <Button variant="outline" size="sm" onClick={() => (showModal = true)}>
        {t('settings.changePassword', undefined, { defaultValue: 'Change password' })}
      </Button>
      {#if twoFactor}
        <Flex align="center" justify="between">
          <span class={cm.textSize('sm')}
            >{t('settings.twoFactor', undefined, {
              defaultValue: 'Two-factor authentication',
            })}{#if twoFactorEnabled}<span
                class={cm.cn(cm.textSize('xs'), cm.textSubtle, cm.sp('ml', 2))}
              >
                {t('settings.twoFactorOn', undefined, { defaultValue: 'On' })}
              </span>{/if}</span
          >
          {#if twoFactorEnabled}
            {#if showRegenerateRecoveryCodes}
              <Flex align="center" gap="xs">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    tfError = ''
                    tfToken = ''
                    tfPassword = ''
                    lastAutoSubmittedToken = ''
                    tfModal = 'regenerate'
                  }}
                  data-mol-id="two-factor-regenerate"
                >
                  {t('settings.twoFactorRegenerate', undefined, {
                    defaultValue: 'Regenerate',
                  })}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    tfError = ''
                    tfToken = ''
                    tfPassword = ''
                    lastAutoSubmittedToken = ''
                    tfModal = 'disable'
                  }}
                  data-mol-id="two-factor-disable"
                >
                  {t('settings.twoFactorDisable', undefined, { defaultValue: 'Disable' })}
                </Button>
              </Flex>
            {:else}
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  tfError = ''
                  tfToken = ''
                  tfPassword = ''
                  lastAutoSubmittedToken = ''
                  tfModal = 'disable'
                }}
                data-mol-id="two-factor-disable"
              >
                {t('settings.twoFactorDisable', undefined, { defaultValue: 'Disable' })}
              </Button>
            {/if}
          {:else}
            <Button
              variant="outline"
              size="sm"
              onClick={startEnable}
              data-mol-id="two-factor-enable"
            >
              {t('settings.twoFactorEnable', undefined, { defaultValue: 'Enable' })}
            </Button>
          {/if}
        </Flex>
      {/if}
    </div>
    {#if typeof children === 'function'}
      {@render children?.()}
    {:else if children !== undefined && children !== null}
      {children}
    {/if}
  </section>

  <Modal
    open={showModal}
    onClose={() => {
      showModal = false
      pwTwoFactorCode = ''
      pwError = ''
      reset?.()
    }}
    title={t('settings.changePasswordModal.title', undefined, {
      defaultValue: 'Change Password',
    })}
  >
    {#if passwordErrorMessage}
      <Alert status="error" className={cm.sp('mb', 4)}>
        {passwordErrorMessage}
      </Alert>
    {/if}
    <form novalidate onsubmit={handleChangePassword} class={cm.stack(4)}>
      <div>
        <Input
          id="current-pw"
          label={t('settings.changePasswordModal.currentPassword', undefined, {
            defaultValue: 'Current Password',
          })}
          type="password"
          value={currentPassword}
          onChange={(e) => (currentPassword = (e.target as HTMLInputElement).value)}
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
          value={newPassword}
          onChange={(e) => (newPassword = (e.target as HTMLInputElement).value)}
          autoComplete="new-password"
          required
        />
      </div>
      {#if needsTwoFactorOnPasswordChange}
        <div>
          <Input
            id="password-two-factor-code"
            label={t('settings.twoFactorCode', undefined, {
              defaultValue: 'Authentication code',
            })}
            type="text"
            value={pwTwoFactorCode}
            onValueChange={(value) => (pwTwoFactorCode = value)}
            autoComplete="one-time-code"
            required
            data-mol-id="password-two-factor-code"
          />
        </div>
      {/if}
      <Button type="submit" fullWidth loading={passwordBusy}>
        {passwordBusy
          ? t('settings.changePasswordModal.changing', undefined, {
              defaultValue: 'Changing...',
            })
          : t('settings.changePassword', undefined, { defaultValue: 'Change password' })}
      </Button>
    </form>
  </Modal>

  {#if twoFactor}
    <Modal
      open={tfModal !== null}
      onClose={closeTf}
      title={tfModal === 'recovery'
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
              })}
    >
      {#if tfError}
        <Alert status="error" className={cm.sp('mb', 4)}>
          {tfError}
        </Alert>
      {/if}
      {#if tfModal === 'enable' && requirePasswordForTwoFactorSetup && !tfSetup}
        <form
          novalidate
          onsubmit={(e) => {
            e.preventDefault()
            if (tfLoading) return
            if (!tfPassword) {
              tfError = t('settings.currentPasswordRequired', undefined, {
                defaultValue: 'Enter your current password.',
              })
              return
            }
            void requestSetup(tfPassword)
          }}
          class={cm.stack(4)}
        >
          <div>
            <Input
              id="tf-setup-password"
              label={t('settings.twoFactorPassword', undefined, {
                defaultValue: 'Current password',
              })}
              type="password"
              value={tfPassword}
              onValueChange={(value) => (tfPassword = value)}
              autoComplete="current-password"
              required
              data-mol-id="two-factor-setup-password"
            />
          </div>
          <Button type="submit" fullWidth loading={tfLoading}>
            {t('settings.continue', undefined, { defaultValue: 'Continue' })}
          </Button>
        </form>
      {/if}
      {#if tfModal === 'enable' && (qrSrc || tfSetup?.secret)}
        <div class={cm.cn(cm.stack(3), cm.sp('mb', 4))}>
          <p class={cm.cn(cm.textSize('sm'), cm.textMuted)}>
            {t('settings.twoFactorScan', undefined, {
              defaultValue:
                'Scan this QR code with your authenticator app, then enter the 6-digit code.',
            })}
          </p>
          {#if qrSrc}
            {#if otpAuthHref}
              <a
                href={otpAuthHref}
                aria-label={t('settings.twoFactorOpenAuthenticator', undefined, {
                  defaultValue: 'Open in authenticator app',
                })}
                data-mol-id="two-factor-qr-link"
              >
                <img
                  src={qrSrc}
                  alt={t('settings.twoFactorQrAlt', undefined, {
                    defaultValue: 'Two-factor QR code',
                  })}
                  class={cm.cn(cm.mxAuto, cm.maxW('xs'))}
                />
              </a>
            {:else}
              <img
                src={qrSrc}
                alt={t('settings.twoFactorQrAlt', undefined, {
                  defaultValue: 'Two-factor QR code',
                })}
                class={cm.cn(cm.mxAuto, cm.maxW('xs'))}
              />
            {/if}
          {/if}
          {#if tfSetup?.secret}
            <p class={cm.cn(cm.textSize('xs'), cm.textSubtle, cm.settingsPanelTwoFactorSecret)}>
              {tfSetup.secret}
            </p>
          {/if}
        </div>
      {/if}
      {#if tfModal === 'recovery'}
        <div class={cm.stack(4)}>
          <p class={cm.cn(cm.textSize('sm'), cm.textMuted)}>
            {t('settings.twoFactorRecoveryCodes', undefined, {
              defaultValue: 'Save these recovery codes somewhere safe. Each code can be used once.',
            })}
          </p>
          <ul role="list" class={cm.stack(1)}>
            {#each recoveryCodes as code (code)}
              <li><code class={cm.textSize('sm')}>{code}</code></li>
            {/each}
          </ul>
          <Flex align="center" gap="sm" wrap="wrap">
            <Button
              variant="outline"
              size="sm"
              data-mol-id="two-factor-recovery-copy"
              onClick={() => {
                const text = recoveryCodes.join('\n')
                void navigator.clipboard
                  ?.writeText(text)
                  .then(() => {
                    recoveryCopied = true
                  })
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
                triggerTextDownload(recoveryCodesFilename, `${recoveryCodes.join('\n')}\n`)}
            >
              {t('settings.downloadCodes', undefined, { defaultValue: 'Download' })}
            </Button>
          </Flex>
          {#if requireRecoveryAck}
            <Checkbox
              id="two-factor-recovery-ack"
              checked={recoveryAcked}
              onCheckedChange={(checked) => {
                recoveryAcked = checked
                if (checked) recoveryAckError = false
              }}
              label={t('settings.twoFactorRecoveryAck', undefined, {
                defaultValue: 'I have saved these recovery codes in a safe place',
              })}
              data-mol-id="two-factor-recovery-ack"
            />
            {#if recoveryAckError}
              <p
                role="alert"
                class={cm.cn(cm.textSize('xs'), cm.textError)}
                data-mol-id="two-factor-recovery-ack-error"
              >
                {t('settings.twoFactorRecoveryAckRequired', undefined, {
                  defaultValue:
                    'Please confirm that you have saved your recovery codes before closing.',
                })}
              </p>
            {/if}
          {/if}
          <Button fullWidth onClick={closeTf} data-mol-id="two-factor-recovery-done">
            {t('settings.done', undefined, { defaultValue: 'Done' })}
          </Button>
        </div>
      {/if}
      {#if tfModal === 'disable' || tfModal === 'regenerate' || (tfModal === 'enable' && tfSetup)}
        <form
          novalidate
          onsubmit={(e) => {
            e.preventDefault()
            void submitTf(
              tfModal === 'disable'
                ? 'disable'
                : tfModal === 'regenerate'
                  ? 'regenerate'
                  : 'enable',
            )
          }}
          class={cm.stack(4)}
        >
          <div>
            <Input
              id="tf-token"
              label={t('settings.twoFactorCode', undefined, {
                defaultValue: 'Authentication code',
              })}
              type="text"
              value={tfToken}
              onChange={(e) => {
                const next = (e.target as HTMLInputElement).value
                tfToken = next
                const trimmed = next.trim()
                if (!/^\d{6}$/.test(trimmed)) {
                  lastAutoSubmittedToken = ''
                  return
                }
                if (
                  autoSubmitTwoFactorCode &&
                  !tfLoading &&
                  (!needPasswordForActiveModal || tfPassword.length > 0) &&
                  lastAutoSubmittedToken !== trimmed
                ) {
                  lastAutoSubmittedToken = trimmed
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
          </div>
          {#if needPasswordForActiveModal}
            <div>
              <Input
                id="tf-password"
                label={t('settings.twoFactorPassword', undefined, {
                  defaultValue: 'Current password',
                })}
                type="password"
                value={tfPassword}
                onValueChange={(value) => (tfPassword = value)}
                autoComplete="current-password"
                data-mol-id="two-factor-password"
                required
              />
            </div>
          {/if}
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
        </form>
      {/if}
    </Modal>
  {/if}
{/if}
