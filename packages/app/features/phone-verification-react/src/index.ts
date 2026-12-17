/**
 * `@molecule/app-phone-verification-react` — composable phone number verification
 * status row and two-step SMS OTP modal for React apps on molecule.dev.
 *
 * Pairs with `@molecule/api-phone-verification` + `@molecule/api-phone-verification-sms`
 * (or custom `onRequestCode` / `onConfirmCode` callbacks) and `@molecule/app-locales-phone-verification`.
 *
 * @example
 * ```tsx
 * import { PhoneVerification } from '@molecule/app-phone-verification-react'
 *
 * function AccountPhone({ phone, verified, onUpdated }: Props) {
 *   return (
 *     <PhoneVerification
 *       phone={phone}
 *       verified={verified}
 *       requirePasswordOnChange
 *       onVerified={(verifiedPhone) => onUpdated(verifiedPhone)}
 *     />
 *   )
 * }
 * ```
 *
 * @module
 */

export * from './PhoneVerification.js'
export * from './PhoneVerificationModal.js'
export * from './types.js'
