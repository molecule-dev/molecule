<!--
  PhoneVerificationModal: two-step phone verification modal (phone entry with
  optional re-authentication -> SMS OTP verification with optional auto-submit
  and resend cooldown).
-->
<script lang="ts">
  import { untrack } from 'svelte'

  import { serverErrorMessage } from '@molecule/app-http'
  import { useHttpClient, useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'
  import { Alert, Button, Flex, Input, Modal } from '@molecule/app-ui-svelte'

  import type {
    PhoneVerificationConfirmOutput,
    PhoneVerificationModalProps,
    PhoneVerificationRequestOutput,
  } from './types.js'

  const {
    open,
    onClose,
    initialPhone = '',
    isChanging = false,
    requirePassword = false,
    requireTwoFactor = false,
    codeLength = 6,
    autoSubmitCode = true,
    requestEndpoint = '/api/phone-verification/request',
    confirmEndpoint = '/api/phone-verification/confirm',
    onRequestCode,
    onConfirmCode,
    onVerified,
    className,
    dataMolId,
    children,
  }: PhoneVerificationModalProps = $props()

  const cm = $derived(getClassMap())
  const { t } = useTranslation()
  const http = useHttpClient()

  let step = $state<'phone' | 'code'>('phone')
  let phone = $state(untrack(() => initialPhone))
  let sentPhone = $state('')
  let displayPhone = $state('')
  let currentPassword = $state('')
  let twoFactorCode = $state('')
  let code = $state('')
  let loading = $state(false)
  let error = $state('')
  let resendSeconds = $state(0)
  let lastAutoSubmittedCode = ''

  $effect(() => {
    if (!open) return
    const nextPhone = initialPhone
    step = 'phone'
    phone = nextPhone
    sentPhone = ''
    displayPhone = ''
    currentPassword = ''
    twoFactorCode = ''
    code = ''
    error = ''
    loading = false
    resendSeconds = 0
    lastAutoSubmittedCode = ''
  })

  $effect(() => {
    if (resendSeconds <= 0) return
    const timer = setTimeout(() => {
      resendSeconds = Math.max(0, resendSeconds - 1)
    }, 1000)
    return () => clearTimeout(timer)
  })

  const submitRequest = async (): Promise<void> => {
    const trimmedPhone = phone.trim()
    if (!trimmedPhone) {
      error = t('phoneVerification.phoneRequired', undefined, {
        defaultValue: 'Enter your phone number.',
      })
      return
    }
    if (requirePassword && !currentPassword) {
      error = t('phoneVerification.passwordRequired', undefined, {
        defaultValue: 'Enter your current password.',
      })
      return
    }
    if (requireTwoFactor && !twoFactorCode.trim()) {
      error = t('phoneVerification.twoFactorRequired', undefined, {
        defaultValue: 'Enter your two-factor code.',
      })
      return
    }

    loading = true
    error = ''
    const payload = {
      phone: trimmedPhone,
      ...(requirePassword ? { currentPassword } : {}),
      ...(requireTwoFactor ? { twoFactorCode: twoFactorCode.trim() } : {}),
    }
    try {
      let result: PhoneVerificationRequestOutput | void
      if (onRequestCode) {
        result = await onRequestCode(payload)
      } else {
        const res = await http.post<PhoneVerificationRequestOutput>(requestEndpoint, payload)
        result = res.data
      }
      const normalizedPhone = typeof result?.phone === 'string' ? result.phone.trim() : ''
      const nextPhone = normalizedPhone || trimmedPhone
      if (normalizedPhone) {
        phone = normalizedPhone
      }
      sentPhone = nextPhone
      displayPhone = result?.maskedPhone || nextPhone
      code = ''
      lastAutoSubmittedCode = ''
      step = 'code'
      if (result?.resendAfterSeconds && result.resendAfterSeconds > 0) {
        resendSeconds = Math.ceil(result.resendAfterSeconds)
      }
    } catch (err) {
      error =
        serverErrorMessage(err) ??
        (err instanceof Error && err.message.trim() ? err.message : null) ??
        t('phoneVerification.requestFailed', undefined, {
          defaultValue: 'Could not send verification code.',
        })
    } finally {
      loading = false
    }
  }

  const submitConfirm = async (rawCode: string): Promise<void> => {
    const cleaned = rawCode.replace(/[\s-]+/g, '')
    if (!cleaned) {
      error = t('phoneVerification.codeRequired', undefined, {
        defaultValue: 'Enter the verification code.',
      })
      return
    }

    loading = true
    error = ''
    const targetPhone = sentPhone || phone.trim()
    const payload = { code: cleaned, phone: targetPhone }
    try {
      let result: PhoneVerificationConfirmOutput | void
      if (onConfirmCode) {
        result = await onConfirmCode(payload)
      } else {
        const res = await http.post<PhoneVerificationConfirmOutput>(confirmEndpoint, payload)
        result = res.data
      }
      const verifiedPhone = result?.phone || targetPhone
      onVerified?.(verifiedPhone)
      onClose()
    } catch (err) {
      error =
        serverErrorMessage(err) ??
        (err instanceof Error && err.message.trim() ? err.message : null) ??
        t('phoneVerification.confirmFailed', undefined, {
          defaultValue: 'Could not verify code.',
        })
    } finally {
      loading = false
    }
  }

  const handleRequestSubmit = (event: SubmitEvent): void => {
    event.preventDefault()
    void submitRequest()
  }

  const handleConfirmSubmit = (event: SubmitEvent): void => {
    event.preventDefault()
    void submitConfirm(code)
  }

  const handleCodeChange = (next: string): void => {
    code = next
    if (error) error = ''
    const digits = next.replace(/\D/g, '')
    if (
      autoSubmitCode &&
      !loading &&
      digits.length === codeLength &&
      lastAutoSubmittedCode !== digits
    ) {
      lastAutoSubmittedCode = digits
      void submitConfirm(digits)
    }
  }

  const title = $derived(
    isChanging
      ? t('phoneVerification.changeModalTitle', undefined, {
          defaultValue: 'Change phone number',
        })
      : t('phoneVerification.modalTitle', undefined, {
          defaultValue: 'Verify phone number',
        }),
  )
</script>

<Modal {open} {onClose} {title}>
  <div class={cm.cn(cm.stack(4), className)} data-mol-id={dataMolId ?? 'phone-verification-modal'}>
    {#if error}
      <Alert status="error">{error}</Alert>
    {/if}

    {#if step === 'phone'}
      <form novalidate onsubmit={handleRequestSubmit} class={cm.stack(4)}>
        <div class={cm.stack(1)}>
          <Input
            type="tel"
            name="phone"
            autoComplete="tel"
            label={t('phoneVerification.phoneLabel', undefined, {
              defaultValue: 'Phone number',
            })}
            placeholder={t('phoneVerification.phonePlaceholder', undefined, {
              defaultValue: '+1 415 555 2671',
            })}
            value={phone}
            onValueChange={(value) => {
              phone = value
              if (error) error = ''
            }}
            required
            data-mol-id="phone-verification-phone-input"
          />
          <p class={cm.cn(cm.textSize('xs'), cm.textMuted)}>
            {t('phoneVerification.phoneHelp', undefined, {
              defaultValue: 'Include your country code (for example +1).',
            })}
          </p>
        </div>

        {#if requirePassword}
          <Input
            type="password"
            name="currentPassword"
            autoComplete="current-password"
            label={t('phoneVerification.currentPasswordLabel', undefined, {
              defaultValue: 'Current password',
            })}
            value={currentPassword}
            onValueChange={(value) => {
              currentPassword = value
              if (error) error = ''
            }}
            required
            data-mol-id="phone-verification-password-input"
          />
        {/if}

        {#if requireTwoFactor}
          <Input
            type="text"
            name="twoFactorCode"
            inputMode="numeric"
            autoComplete="one-time-code"
            label={t('phoneVerification.twoFactorCodeLabel', undefined, {
              defaultValue: 'Two-factor code',
            })}
            value={twoFactorCode}
            onValueChange={(value) => {
              twoFactorCode = value
              if (error) error = ''
            }}
            required
            data-mol-id="phone-verification-2fa-input"
          />
        {/if}

        <Flex justify="end" gap="sm">
          <Button variant="ghost" onClick={onClose} disabled={loading}>
            {t('phoneVerification.cancel', undefined, { defaultValue: 'Cancel' })}
          </Button>
          <Button type="submit" {loading} data-mol-id="phone-verification-send">
            {loading
              ? t('phoneVerification.sending', undefined, { defaultValue: 'Sending...' })
              : t('phoneVerification.sendCode', undefined, { defaultValue: 'Send code' })}
          </Button>
        </Flex>
      </form>
    {:else}
      <form novalidate onsubmit={handleConfirmSubmit} class={cm.stack(4)}>
        <p class={cm.textSize('sm')}>
          {t(
            'phoneVerification.codeSentTo',
            { phone: displayPhone || sentPhone },
            { defaultValue: 'Enter the verification code sent to {{phone}}.' },
          )}
        </p>

        <Input
          type="text"
          name="code"
          inputMode="numeric"
          autoComplete="one-time-code"
          label={t('phoneVerification.codeLabel', undefined, {
            defaultValue: 'Verification code',
          })}
          placeholder={t('phoneVerification.codePlaceholder', undefined, {
            defaultValue: '123456',
          })}
          value={code}
          onValueChange={handleCodeChange}
          required
          data-mol-id="phone-verification-code-input"
        />

        <Flex align="center" justify="between" gap="sm">
          <Button
            variant="ghost"
            size="sm"
            disabled={loading || resendSeconds > 0}
            onClick={() => void submitRequest()}
            data-mol-id="phone-verification-resend"
          >
            {resendSeconds > 0
              ? t(
                  'phoneVerification.resendIn',
                  { seconds: resendSeconds },
                  { defaultValue: 'Resend in {{seconds}}s' },
                )
              : t('phoneVerification.resendCode', undefined, {
                  defaultValue: 'Resend code',
                })}
          </Button>

          <Flex gap="sm">
            <Button
              variant="ghost"
              disabled={loading}
              onClick={() => {
                step = 'phone'
                code = ''
                error = ''
                lastAutoSubmittedCode = ''
              }}
              data-mol-id="phone-verification-back"
            >
              {t('phoneVerification.back', undefined, { defaultValue: 'Back' })}
            </Button>
            <Button type="submit" {loading} data-mol-id="phone-verification-confirm">
              {loading
                ? t('phoneVerification.verifying', undefined, { defaultValue: 'Verifying...' })
                : t('phoneVerification.confirmCode', undefined, {
                    defaultValue: 'Verify code',
                  })}
            </Button>
          </Flex>
        </Flex>
      </form>
    {/if}

    {#if typeof children === 'function'}
      {@render children?.()}
    {:else if children !== undefined && children !== null}
      {children}
    {/if}
  </div>
</Modal>
