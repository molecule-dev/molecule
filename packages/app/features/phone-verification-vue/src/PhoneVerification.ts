/**
 * Vue composable phone verification status row paired with
 * {@link PhoneVerificationModal}.
 *
 * Vue counterpart of `@molecule/app-phone-verification-react`'s
 * `PhoneVerification` — the same props, DOM, callbacks and service calls.
 *
 * @module
 */

import { defineComponent, h, type PropType, type Ref, ref, type VNodeChild } from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { Badge, Button, Flex } from '@molecule/app-ui-vue'
import { toChildArray, useTranslation } from '@molecule/app-vue'

import { PhoneVerificationModal } from './PhoneVerificationModal.js'
import type { PhoneVerificationProps } from './types.js'

/**
 * Composable phone verification status row paired with {@link PhoneVerificationModal}.
 *
 * Displays the user's current phone number (or "Not set"), a verified/unverified
 * status badge, and a trigger button that opens the two-step SMS verification modal.
 * Pass default slot content (or `children`) to compose extra help text or status notes
 * beside the row.
 *
 * @returns The phone verification status row and modal component.
 */
export const PhoneVerification = defineComponent({
  name: 'PhoneVerification',
  props: {
    phone: {
      type: String as PropType<string | null>,
      default: undefined,
    },
    verified: {
      type: Boolean,
      default: false,
    },
    requirePasswordOnChange: {
      type: Boolean,
      default: false,
    },
    requireTwoFactorOnChange: {
      type: Boolean,
      default: false,
    },
    codeLength: {
      type: Number,
      default: 6,
    },
    autoSubmitCode: {
      type: Boolean,
      default: true,
    },
    requestEndpoint: {
      type: String,
      default: '/api/phone-verification/request',
    },
    confirmEndpoint: {
      type: String,
      default: '/api/phone-verification/confirm',
    },
    onRequestCode: Function as PropType<PhoneVerificationProps['onRequestCode']>,
    onConfirmCode: Function as PropType<PhoneVerificationProps['onConfirmCode']>,
    onVerified: Function as PropType<PhoneVerificationProps['onVerified']>,
    disabled: {
      type: Boolean,
      default: false,
    },
    className: String,
    dataMolId: String,
    children: null,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    const { t } = useTranslation()
    const modalOpen: Ref<boolean> = ref(false)

    return (): VNodeChild => {
      const trimmedPhone = typeof props.phone === 'string' ? props.phone.trim() : ''
      const isVerified = Boolean(trimmedPhone && props.verified)

      return h(
        'div',
        {
          class: cm.cn(cm.stack(2), props.className),
          'data-mol-id': props.dataMolId ?? 'phone-verification',
        },
        [
          h(Flex, { align: 'center', justify: 'between', gap: 'sm' }, () => [
            h('div', { class: cm.stack(1) }, [
              h(Flex, { align: 'center', gap: 'xs' }, () => [
                h('span', { class: cm.cn(cm.textSize('sm'), cm.fontWeight('medium')) }, [
                  t('phoneVerification.label', undefined, { defaultValue: 'Phone number' }),
                ]),
                trimmedPhone
                  ? h(
                      Badge,
                      {
                        color: isVerified ? 'success' : 'secondary',
                        size: 'sm',
                        'data-mol-id': 'phone-verification-status',
                      },
                      () => [
                        isVerified
                          ? t('phoneVerification.verified', undefined, { defaultValue: 'Verified' })
                          : t('phoneVerification.unverified', undefined, {
                              defaultValue: 'Not verified',
                            }),
                      ],
                    )
                  : null,
              ]),
              h(
                'p',
                {
                  class: cm.cn(cm.textSize('sm'), cm.textMuted),
                  'data-mol-id': 'phone-verification-value',
                },
                [
                  trimmedPhone ||
                    t('phoneVerification.notSet', undefined, { defaultValue: 'Not set' }),
                ],
              ),
            ]),
            h(
              Button,
              {
                variant: 'outline',
                size: 'sm',
                disabled: props.disabled,
                onClick: () => {
                  modalOpen.value = true
                },
                'data-mol-id': 'phone-verification-trigger',
              },
              () => [
                isVerified
                  ? t('phoneVerification.change', undefined, { defaultValue: 'Change phone' })
                  : t('phoneVerification.verify', undefined, { defaultValue: 'Verify phone' }),
              ],
            ),
          ]),
          ...toChildArray(slots.default ? slots.default() : props.children),
          h(PhoneVerificationModal, {
            open: modalOpen.value,
            onClose: () => {
              modalOpen.value = false
            },
            initialPhone: isVerified ? '' : trimmedPhone,
            isChanging: isVerified,
            requirePassword: Boolean(isVerified && props.requirePasswordOnChange),
            requireTwoFactor: Boolean(isVerified && props.requireTwoFactorOnChange),
            codeLength: props.codeLength,
            autoSubmitCode: props.autoSubmitCode,
            requestEndpoint: props.requestEndpoint,
            confirmEndpoint: props.confirmEndpoint,
            onRequestCode: props.onRequestCode,
            onConfirmCode: props.onConfirmCode,
            onVerified: props.onVerified,
          }),
        ],
      )
    }
  },
})
