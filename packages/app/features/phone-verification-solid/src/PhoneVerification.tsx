/**
 * Composable phone verification status row.
 *
 * @module
 */

import { createSignal, type JSX, Show } from 'solid-js'

import { useTranslation } from '@molecule/app-solid'
import { getClassMap, molIdProps } from '@molecule/app-ui'
import { Badge, Button, Flex } from '@molecule/app-ui-solid'

import { PhoneVerificationModal } from './PhoneVerificationModal.jsx'
import type { PhoneVerificationProps } from './types.js'

/**
 * Composable phone verification status row paired with {@link PhoneVerificationModal}.
 *
 * Displays the user's current phone number (or "Not set"), a verified/unverified
 * status badge, and a trigger button that opens the two-step SMS verification modal.
 * Pass `children` to compose extra help text or status notes beside the row.
 *
 * @param props - Component props.
 * @returns The phone verification status row and modal.
 */
export function PhoneVerification(props: PhoneVerificationProps = {}): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const [modalOpen, setModalOpen] = createSignal(false)

  const trimmedPhone = (): string => (typeof props.phone === 'string' ? props.phone.trim() : '')
  const isVerified = (): boolean => Boolean(trimmedPhone() && props.verified)

  return (
    <div
      class={cm.cn(cm.stack(2), props.className)}
      data-mol-id={props.dataMolId ?? 'phone-verification'}
    >
      <Flex align="center" justify="between" gap="sm">
        <div class={cm.stack(1)}>
          <Flex align="center" gap="xs">
            <span class={cm.cn(cm.textSize('sm'), cm.fontWeight('medium'))}>
              {t('phoneVerification.label', undefined, { defaultValue: 'Phone number' })}
            </span>
            <Show when={trimmedPhone()}>
              <Badge
                color={isVerified() ? 'success' : 'secondary'}
                size="sm"
                {...molIdProps('phone-verification-status')}
              >
                {isVerified()
                  ? t('phoneVerification.verified', undefined, { defaultValue: 'Verified' })
                  : t('phoneVerification.unverified', undefined, { defaultValue: 'Not verified' })}
              </Badge>
            </Show>
          </Flex>
          <p class={cm.cn(cm.textSize('sm'), cm.textMuted)} data-mol-id="phone-verification-value">
            {trimmedPhone() ||
              t('phoneVerification.notSet', undefined, { defaultValue: 'Not set' })}
          </p>
        </div>

        <Button
          variant="outline"
          size="sm"
          disabled={props.disabled ?? false}
          onClick={() => setModalOpen(true)}
          {...molIdProps('phone-verification-trigger')}
        >
          {isVerified()
            ? t('phoneVerification.change', undefined, { defaultValue: 'Change phone' })
            : t('phoneVerification.verify', undefined, { defaultValue: 'Verify phone' })}
        </Button>
      </Flex>

      {props.children}

      <PhoneVerificationModal
        open={modalOpen()}
        onClose={() => setModalOpen(false)}
        initialPhone={isVerified() ? '' : trimmedPhone()}
        isChanging={isVerified()}
        requirePassword={Boolean(isVerified() && props.requirePasswordOnChange)}
        requireTwoFactor={Boolean(isVerified() && props.requireTwoFactorOnChange)}
        codeLength={props.codeLength ?? 6}
        autoSubmitCode={props.autoSubmitCode ?? true}
        requestEndpoint={props.requestEndpoint ?? '/api/phone-verification/request'}
        confirmEndpoint={props.confirmEndpoint ?? '/api/phone-verification/confirm'}
        onRequestCode={props.onRequestCode}
        onConfirmCode={props.onConfirmCode}
        onVerified={props.onVerified}
      />
    </div>
  )
}
