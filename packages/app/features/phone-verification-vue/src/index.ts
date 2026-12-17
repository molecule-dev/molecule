/**
 * `@molecule/app-phone-verification-vue` — composable phone number verification
 * status row and two-step SMS OTP modal for Vue apps on molecule.dev.
 *
 * Vue counterpart of `@molecule/app-phone-verification-react`: the same props
 * (React names), the same DOM for the same input, the same ClassMap tokens and
 * i18n keys. Pairs with `@molecule/api-phone-verification` +
 * `@molecule/api-phone-verification-sms` (or custom `onRequestCode` /
 * `onConfirmCode` callbacks) and `@molecule/app-locales-phone-verification`.
 *
 * @example
 * ```ts
 * import { defineComponent, h } from 'vue'
 * import { PhoneVerification } from '@molecule/app-phone-verification-vue'
 *
 * const AccountPhone = defineComponent({
 *   props: { phone: String, verified: Boolean },
 *   setup(props) {
 *     return () =>
 *       h(PhoneVerification, {
 *         phone: props.phone,
 *         verified: props.verified,
 *         requirePasswordOnChange: true,
 *         onVerified: (verifiedPhone) => {
 *           console.log('Verified:', verifiedPhone)
 *         },
 *       })
 *   },
 * })
 * ```
 *
 * @module
 */

export * from './PhoneVerification.js'
export * from './PhoneVerificationModal.js'
export * from './types.js'
