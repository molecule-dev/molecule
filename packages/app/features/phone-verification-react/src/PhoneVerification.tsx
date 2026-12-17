import type { JSX } from 'react'
import { useState } from 'react'

import { useTranslation } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'
import { Badge, Button, Flex } from '@molecule/app-ui-react'
import { Box, Text } from '@molecule/app-ui-react/elements'

import { PhoneVerificationModal } from './PhoneVerificationModal.js'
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
export function PhoneVerification({
  phone,
  verified = false,
  requirePasswordOnChange = false,
  requireTwoFactorOnChange = false,
  codeLength = 6,
  autoSubmitCode = true,
  requestEndpoint = '/api/phone-verification/request',
  confirmEndpoint = '/api/phone-verification/confirm',
  onRequestCode,
  onConfirmCode,
  onVerified,
  disabled = false,
  className,
  dataMolId,
  children,
}: PhoneVerificationProps = {}): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const [modalOpen, setModalOpen] = useState(false)

  const trimmedPhone = typeof phone === 'string' ? phone.trim() : ''
  const isVerified = Boolean(trimmedPhone && verified)

  return (
    <Box
      as="div"
      className={cm.cn(cm.stack(2), className)}
      data-mol-id={dataMolId ?? 'phone-verification'}
    >
      <Flex align="center" justify="between" gap="sm">
        <Box as="div" className={cm.stack(1)}>
          <Flex align="center" gap="xs">
            <Text as="span" className={cm.cn(cm.textSize('sm'), cm.fontWeight('medium'))}>
              {t('phoneVerification.label', undefined, { defaultValue: 'Phone number' })}
            </Text>
            {trimmedPhone ? (
              <Badge
                color={isVerified ? 'success' : 'secondary'}
                size="sm"
                data-mol-id="phone-verification-status"
              >
                {isVerified
                  ? t('phoneVerification.verified', undefined, { defaultValue: 'Verified' })
                  : t('phoneVerification.unverified', undefined, { defaultValue: 'Not verified' })}
              </Badge>
            ) : null}
          </Flex>
          <Text
            as="p"
            className={cm.cn(cm.textSize('sm'), cm.textMuted)}
            data-mol-id="phone-verification-value"
          >
            {trimmedPhone || t('phoneVerification.notSet', undefined, { defaultValue: 'Not set' })}
          </Text>
        </Box>

        <Button
          variant="outline"
          size="sm"
          disabled={disabled}
          onClick={() => setModalOpen(true)}
          data-mol-id="phone-verification-trigger"
        >
          {isVerified
            ? t('phoneVerification.change', undefined, { defaultValue: 'Change phone' })
            : t('phoneVerification.verify', undefined, { defaultValue: 'Verify phone' })}
        </Button>
      </Flex>

      {children}

      <PhoneVerificationModal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        initialPhone={isVerified ? '' : trimmedPhone}
        isChanging={isVerified}
        requirePassword={Boolean(isVerified && requirePasswordOnChange)}
        requireTwoFactor={Boolean(isVerified && requireTwoFactorOnChange)}
        codeLength={codeLength}
        autoSubmitCode={autoSubmitCode}
        requestEndpoint={requestEndpoint}
        confirmEndpoint={confirmEndpoint}
        onRequestCode={onRequestCode}
        onConfirmCode={onConfirmCode}
        onVerified={onVerified}
      />
    </Box>
  )
}
