/**
 * Two-step phone verification modal.
 *
 * @module
 */

import { createEffect, createSignal, type JSX, onCleanup, Show } from 'solid-js'

import { serverErrorMessage } from '@molecule/app-http'
import { useHttpClient, useTranslation } from '@molecule/app-solid'
import { getClassMap, molIdProps } from '@molecule/app-ui'
import { Alert, Button, Flex, Input, Modal } from '@molecule/app-ui-solid'

import type {
  PhoneVerificationConfirmOutput,
  PhoneVerificationModalProps,
  PhoneVerificationRequestOutput,
} from './types.js'

/**
 * Reads the string value supplied by an input event across renderers.
 *
 * @param event - The DOM input or change event.
 * @returns The event target's string value, or an empty string.
 */
function inputValue(event: Event): string {
  const target = event.target
  return target && 'value' in target && typeof target.value === 'string' ? target.value : ''
}

/**
 * Two-step phone verification modal (phone entry with optional re-authentication ->
 * SMS OTP verification with optional auto-submit and resend cooldown).
 *
 * @param props - Component props.
 * @returns The verification modal.
 */
export function PhoneVerificationModal(props: PhoneVerificationModalProps): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const http = useHttpClient()

  const initialPhone = (): string => props.initialPhone ?? ''
  const isChanging = (): boolean => props.isChanging ?? false
  const requirePassword = (): boolean => props.requirePassword ?? false
  const requireTwoFactor = (): boolean => props.requireTwoFactor ?? false
  const codeLength = (): number => props.codeLength ?? 6
  const autoSubmitCode = (): boolean => props.autoSubmitCode ?? true
  const requestEndpoint = (): string => props.requestEndpoint ?? '/api/phone-verification/request'
  const confirmEndpoint = (): string => props.confirmEndpoint ?? '/api/phone-verification/confirm'

  const [step, setStep] = createSignal<'phone' | 'code'>('phone')
  const [phone, setPhone] = createSignal(initialPhone())
  const [sentPhone, setSentPhone] = createSignal('')
  const [displayPhone, setDisplayPhone] = createSignal('')
  const [currentPassword, setCurrentPassword] = createSignal('')
  const [twoFactorCode, setTwoFactorCode] = createSignal('')
  const [code, setCode] = createSignal('')
  const [loading, setLoading] = createSignal(false)
  const [error, setError] = createSignal('')
  const [resendSeconds, setResendSeconds] = createSignal(0)
  let lastAutoSubmittedCode = ''

  createEffect(() => {
    const isOpen = props.open
    const seed = initialPhone()
    if (!isOpen) return
    setStep('phone')
    setPhone(seed)
    setSentPhone('')
    setDisplayPhone('')
    setCurrentPassword('')
    setTwoFactorCode('')
    setCode('')
    setError('')
    setLoading(false)
    setResendSeconds(0)
    lastAutoSubmittedCode = ''
  })

  createEffect(() => {
    if (resendSeconds() <= 0) return
    const timer = setTimeout(() => {
      setResendSeconds((prev) => Math.max(0, prev - 1))
    }, 1000)
    onCleanup(() => clearTimeout(timer))
  })

  const syncControlledValue =
    (readValue: () => string): ((node: HTMLElement | null) => void) =>
    (node) => {
      const input = node as HTMLInputElement | null
      createEffect(() => {
        const next = readValue()
        if (input && input.value !== next) input.value = next
      })
    }

  const submitRequest = async (): Promise<void> => {
    const trimmedPhone = phone().trim()
    if (!trimmedPhone) {
      setError(
        t('phoneVerification.phoneRequired', undefined, {
          defaultValue: 'Enter your phone number.',
        }),
      )
      return
    }
    if (requirePassword() && !currentPassword()) {
      setError(
        t('phoneVerification.passwordRequired', undefined, {
          defaultValue: 'Enter your current password.',
        }),
      )
      return
    }
    if (requireTwoFactor() && !twoFactorCode().trim()) {
      setError(
        t('phoneVerification.twoFactorRequired', undefined, {
          defaultValue: 'Enter your two-factor code.',
        }),
      )
      return
    }

    setLoading(true)
    setError('')
    const payload = {
      phone: trimmedPhone,
      ...(requirePassword() ? { currentPassword: currentPassword() } : {}),
      ...(requireTwoFactor() ? { twoFactorCode: twoFactorCode().trim() } : {}),
    }
    try {
      let result: PhoneVerificationRequestOutput | void
      if (props.onRequestCode) {
        result = await props.onRequestCode(payload)
      } else {
        const res = await http.post<PhoneVerificationRequestOutput>(requestEndpoint(), payload)
        result = res.data
      }
      const normalizedPhone = typeof result?.phone === 'string' ? result.phone.trim() : ''
      const nextPhone = normalizedPhone || trimmedPhone
      if (normalizedPhone) {
        setPhone(normalizedPhone)
      }
      setSentPhone(nextPhone)
      setDisplayPhone(result?.maskedPhone || nextPhone)
      setCode('')
      lastAutoSubmittedCode = ''
      setStep('code')
      if (result?.resendAfterSeconds && result.resendAfterSeconds > 0) {
        setResendSeconds(Math.ceil(result.resendAfterSeconds))
      }
    } catch (err) {
      setError(
        serverErrorMessage(err) ??
          (err instanceof Error && err.message.trim() ? err.message : null) ??
          t('phoneVerification.requestFailed', undefined, {
            defaultValue: 'Could not send verification code.',
          }),
      )
    } finally {
      setLoading(false)
    }
  }

  const submitConfirm = async (rawCode: string): Promise<void> => {
    const cleaned = rawCode.replace(/[\s-]+/g, '')
    if (!cleaned) {
      setError(
        t('phoneVerification.codeRequired', undefined, {
          defaultValue: 'Enter the verification code.',
        }),
      )
      return
    }

    setLoading(true)
    setError('')
    const targetPhone = sentPhone() || phone().trim()
    const payload = { code: cleaned, phone: targetPhone }
    try {
      let result: PhoneVerificationConfirmOutput | void
      if (props.onConfirmCode) {
        result = await props.onConfirmCode(payload)
      } else {
        const res = await http.post<PhoneVerificationConfirmOutput>(confirmEndpoint(), payload)
        result = res.data
      }
      const verifiedPhone = result?.phone || targetPhone
      props.onVerified?.(verifiedPhone)
      props.onClose()
    } catch (err) {
      setError(
        serverErrorMessage(err) ??
          (err instanceof Error && err.message.trim() ? err.message : null) ??
          t('phoneVerification.confirmFailed', undefined, {
            defaultValue: 'Could not verify code.',
          }),
      )
    } finally {
      setLoading(false)
    }
  }

  const handleRequestSubmit = (event: SubmitEvent): void => {
    event.preventDefault()
    void submitRequest()
  }

  const handleConfirmSubmit = (event: SubmitEvent): void => {
    event.preventDefault()
    void submitConfirm(code())
  }

  const handleCodeChange = (event: Event): void => {
    const next = inputValue(event)
    setCode(next)
    if (error()) setError('')
    const digits = next.replace(/\D/g, '')
    if (
      autoSubmitCode() &&
      !loading() &&
      digits.length === codeLength() &&
      lastAutoSubmittedCode !== digits
    ) {
      lastAutoSubmittedCode = digits
      void submitConfirm(digits)
    }
  }

  const title = (): string =>
    isChanging()
      ? t('phoneVerification.changeModalTitle', undefined, {
          defaultValue: 'Change phone number',
        })
      : t('phoneVerification.modalTitle', undefined, {
          defaultValue: 'Verify phone number',
        })

  return (
    <Modal open={props.open} onClose={() => props.onClose()} title={title()}>
      <div
        class={cm.cn(cm.stack(4), props.className)}
        data-mol-id={props.dataMolId ?? 'phone-verification-modal'}
      >
        <Show when={error()}>
          <Alert status="error">{error()}</Alert>
        </Show>

        <Show
          when={step() === 'phone'}
          fallback={
            <form noValidate onSubmit={handleConfirmSubmit} class={cm.stack(4)}>
              <p class={cm.textSize('sm')}>
                {t(
                  'phoneVerification.codeSentTo',
                  { phone: displayPhone() || sentPhone() },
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
                value={code()}
                onChange={handleCodeChange}
                {...{ ref: syncControlledValue(code) }}
                required
                {...molIdProps('phone-verification-code-input')}
              />

              <Flex align="center" justify="between" gap="sm">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={loading() || resendSeconds() > 0}
                  onClick={() => void submitRequest()}
                  {...molIdProps('phone-verification-resend')}
                >
                  {resendSeconds() > 0
                    ? t(
                        'phoneVerification.resendIn',
                        { seconds: resendSeconds() },
                        { defaultValue: 'Resend in {{seconds}}s' },
                      )
                    : t('phoneVerification.resendCode', undefined, {
                        defaultValue: 'Resend code',
                      })}
                </Button>

                <Flex gap="sm">
                  <Button
                    variant="ghost"
                    disabled={loading()}
                    onClick={() => {
                      setStep('phone')
                      setCode('')
                      setError('')
                      lastAutoSubmittedCode = ''
                    }}
                    {...molIdProps('phone-verification-back')}
                  >
                    {t('phoneVerification.back', undefined, { defaultValue: 'Back' })}
                  </Button>
                  <Button
                    type="submit"
                    loading={loading()}
                    {...molIdProps('phone-verification-confirm')}
                  >
                    {loading()
                      ? t('phoneVerification.verifying', undefined, {
                          defaultValue: 'Verifying...',
                        })
                      : t('phoneVerification.confirmCode', undefined, {
                          defaultValue: 'Verify code',
                        })}
                  </Button>
                </Flex>
              </Flex>
            </form>
          }
        >
          <form noValidate onSubmit={handleRequestSubmit} class={cm.stack(4)}>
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
                value={phone()}
                onChange={(event) => {
                  setPhone(inputValue(event))
                  if (error()) setError('')
                }}
                {...{ ref: syncControlledValue(phone) }}
                required
                {...molIdProps('phone-verification-phone-input')}
              />
              <p class={cm.cn(cm.textSize('xs'), cm.textMuted)}>
                {t('phoneVerification.phoneHelp', undefined, {
                  defaultValue: 'Include your country code (for example +1).',
                })}
              </p>
            </div>

            <Show when={requirePassword()}>
              <Input
                type="password"
                name="currentPassword"
                autoComplete="current-password"
                label={t('phoneVerification.currentPasswordLabel', undefined, {
                  defaultValue: 'Current password',
                })}
                value={currentPassword()}
                onChange={(event) => {
                  setCurrentPassword(inputValue(event))
                  if (error()) setError('')
                }}
                {...{ ref: syncControlledValue(currentPassword) }}
                required
                {...molIdProps('phone-verification-password-input')}
              />
            </Show>

            <Show when={requireTwoFactor()}>
              <Input
                type="text"
                name="twoFactorCode"
                inputMode="numeric"
                autoComplete="one-time-code"
                label={t('phoneVerification.twoFactorCodeLabel', undefined, {
                  defaultValue: 'Two-factor code',
                })}
                value={twoFactorCode()}
                onChange={(event) => {
                  setTwoFactorCode(inputValue(event))
                  if (error()) setError('')
                }}
                {...{ ref: syncControlledValue(twoFactorCode) }}
                required
                {...molIdProps('phone-verification-2fa-input')}
              />
            </Show>

            <Flex justify="end" gap="sm">
              <Button variant="ghost" onClick={() => props.onClose()} disabled={loading()}>
                {t('phoneVerification.cancel', undefined, { defaultValue: 'Cancel' })}
              </Button>
              <Button type="submit" loading={loading()} {...molIdProps('phone-verification-send')}>
                {loading()
                  ? t('phoneVerification.sending', undefined, { defaultValue: 'Sending...' })
                  : t('phoneVerification.sendCode', undefined, { defaultValue: 'Send code' })}
              </Button>
            </Flex>
          </form>
        </Show>

        {props.children}
      </div>
    </Modal>
  )
}
