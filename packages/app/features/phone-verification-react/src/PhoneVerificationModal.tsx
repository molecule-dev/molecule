import type { JSX } from 'react'
import { useEffect, useRef, useState } from 'react'

import { serverErrorMessage } from '@molecule/app-http'
import { useHttpClient, useTranslation } from '@molecule/app-react'
import { getClassMap, type KitEvent } from '@molecule/app-ui'
import { Alert, Button, Flex, Input, Modal } from '@molecule/app-ui-react'
import { Box, FormArea, Text } from '@molecule/app-ui-react/elements'

import type {
  PhoneVerificationConfirmOutput,
  PhoneVerificationModalProps,
  PhoneVerificationRequestOutput,
} from './types.js'

/** Reads the string value supplied by an input event across renderers. */
function inputValue(event: KitEvent): string {
  const target = event.target
  return target && 'value' in target && typeof target.value === 'string' ? target.value : ''
}

/**
 * Two-step phone verification modal (phone entry with optional re-authentication →
 * SMS OTP verification with optional auto-submit and resend cooldown).
 *
 * @param props - Component props.
 * @returns The verification modal.
 */
export function PhoneVerificationModal({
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
}: PhoneVerificationModalProps): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const http = useHttpClient()

  const [step, setStep] = useState<'phone' | 'code'>('phone')
  const [phone, setPhone] = useState(initialPhone)
  const [sentPhone, setSentPhone] = useState('')
  const [displayPhone, setDisplayPhone] = useState('')
  const [currentPassword, setCurrentPassword] = useState('')
  const [twoFactorCode, setTwoFactorCode] = useState('')
  const [code, setCode] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [resendSeconds, setResendSeconds] = useState(0)
  const lastAutoSubmittedCode = useRef('')

  useEffect(() => {
    if (!open) return
    setStep('phone')
    setPhone(initialPhone)
    setSentPhone('')
    setDisplayPhone('')
    setCurrentPassword('')
    setTwoFactorCode('')
    setCode('')
    setError('')
    setLoading(false)
    setResendSeconds(0)
    lastAutoSubmittedCode.current = ''
  }, [open, initialPhone])

  useEffect(() => {
    if (resendSeconds <= 0) return
    const timer = setTimeout(() => {
      setResendSeconds((prev) => Math.max(0, prev - 1))
    }, 1000)
    return () => clearTimeout(timer)
  }, [resendSeconds])

  const submitRequest = async (): Promise<void> => {
    const trimmedPhone = phone.trim()
    if (!trimmedPhone) {
      setError(
        t('phoneVerification.phoneRequired', undefined, {
          defaultValue: 'Enter your phone number.',
        }),
      )
      return
    }
    if (requirePassword && !currentPassword) {
      setError(
        t('phoneVerification.passwordRequired', undefined, {
          defaultValue: 'Enter your current password.',
        }),
      )
      return
    }
    if (requireTwoFactor && !twoFactorCode.trim()) {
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
        setPhone(normalizedPhone)
      }
      setSentPhone(nextPhone)
      setDisplayPhone(result?.maskedPhone || nextPhone)
      setCode('')
      lastAutoSubmittedCode.current = ''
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

  const handleRequestSubmit = (event: KitEvent): void => {
    event.preventDefault?.()
    void submitRequest()
  }

  const handleConfirmSubmit = (event: KitEvent): void => {
    event.preventDefault?.()
    void submitConfirm(code)
  }

  const handleCodeChange = (event: KitEvent): void => {
    const next = inputValue(event)
    setCode(next)
    if (error) setError('')
    const digits = next.replace(/\D/g, '')
    if (
      autoSubmitCode &&
      !loading &&
      digits.length === codeLength &&
      lastAutoSubmittedCode.current !== digits
    ) {
      lastAutoSubmittedCode.current = digits
      void submitConfirm(digits)
    }
  }

  const title = isChanging
    ? t('phoneVerification.changeModalTitle', undefined, {
        defaultValue: 'Change phone number',
      })
    : t('phoneVerification.modalTitle', undefined, {
        defaultValue: 'Verify phone number',
      })

  return (
    <Modal open={open} onClose={onClose} title={title}>
      <Box
        as="div"
        className={cm.cn(cm.stack(4), className)}
        data-mol-id={dataMolId ?? 'phone-verification-modal'}
      >
        {error ? <Alert status="error">{error}</Alert> : null}

        {step === 'phone' ? (
          <FormArea as="form" noValidate onSubmit={handleRequestSubmit} className={cm.stack(4)}>
            <Box as="div" className={cm.stack(1)}>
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
                onChange={(event: KitEvent) => {
                  setPhone(inputValue(event))
                  if (error) setError('')
                }}
                required
                data-mol-id="phone-verification-phone-input"
              />
              <Text as="p" className={cm.cn(cm.textSize('xs'), cm.textMuted)}>
                {t('phoneVerification.phoneHelp', undefined, {
                  defaultValue: 'Include your country code (for example +1).',
                })}
              </Text>
            </Box>

            {requirePassword ? (
              <Input
                type="password"
                name="currentPassword"
                autoComplete="current-password"
                label={t('phoneVerification.currentPasswordLabel', undefined, {
                  defaultValue: 'Current password',
                })}
                value={currentPassword}
                onChange={(event: KitEvent) => {
                  setCurrentPassword(inputValue(event))
                  if (error) setError('')
                }}
                required
                data-mol-id="phone-verification-password-input"
              />
            ) : null}

            {requireTwoFactor ? (
              <Input
                type="text"
                name="twoFactorCode"
                inputMode="numeric"
                autoComplete="one-time-code"
                label={t('phoneVerification.twoFactorCodeLabel', undefined, {
                  defaultValue: 'Two-factor code',
                })}
                value={twoFactorCode}
                onChange={(event: KitEvent) => {
                  setTwoFactorCode(inputValue(event))
                  if (error) setError('')
                }}
                required
                data-mol-id="phone-verification-2fa-input"
              />
            ) : null}

            <Flex justify="end" gap="sm">
              <Button variant="ghost" onClick={onClose} disabled={loading}>
                {t('phoneVerification.cancel', undefined, { defaultValue: 'Cancel' })}
              </Button>
              <Button type="submit" loading={loading} data-mol-id="phone-verification-send">
                {loading
                  ? t('phoneVerification.sending', undefined, { defaultValue: 'Sending...' })
                  : t('phoneVerification.sendCode', undefined, { defaultValue: 'Send code' })}
              </Button>
            </Flex>
          </FormArea>
        ) : (
          <FormArea as="form" noValidate onSubmit={handleConfirmSubmit} className={cm.stack(4)}>
            <Text as="p" className={cm.textSize('sm')}>
              {t(
                'phoneVerification.codeSentTo',
                { phone: displayPhone || sentPhone },
                { defaultValue: 'Enter the verification code sent to {{phone}}.' },
              )}
            </Text>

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
              onChange={handleCodeChange}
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
                    setStep('phone')
                    setCode('')
                    setError('')
                    lastAutoSubmittedCode.current = ''
                  }}
                  data-mol-id="phone-verification-back"
                >
                  {t('phoneVerification.back', undefined, { defaultValue: 'Back' })}
                </Button>
                <Button type="submit" loading={loading} data-mol-id="phone-verification-confirm">
                  {loading
                    ? t('phoneVerification.verifying', undefined, { defaultValue: 'Verifying...' })
                    : t('phoneVerification.confirmCode', undefined, {
                        defaultValue: 'Verify code',
                      })}
                </Button>
              </Flex>
            </Flex>
          </FormArea>
        )}

        {children}
      </Box>
    </Modal>
  )
}
