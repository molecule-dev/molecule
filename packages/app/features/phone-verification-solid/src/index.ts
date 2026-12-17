/**
 * `@molecule/app-phone-verification-solid` — composable phone number verification
 * status row and two-step SMS OTP modal for Solid apps on molecule.dev.
 *
 * Pairs with `@molecule/api-phone-verification` + `@molecule/api-phone-verification-sms`
 * (or custom `onRequestCode` / `onConfirmCode` callbacks) and `@molecule/app-locales-phone-verification`.
 *
 * @example
 * ```tsx
 * import { PhoneVerification } from '@molecule/app-phone-verification-solid'
 *
 * function AccountPhone(props: {
 *   phone?: string | null
 *   verified?: boolean
 *   onUpdated: (phone: string) => void
 * }) {
 *   return (
 *     <PhoneVerification
 *       phone={props.phone}
 *       verified={props.verified}
 *       requirePasswordOnChange
 *       onVerified={(verifiedPhone) => props.onUpdated(verifiedPhone)}
 *     />
 *   )
 * }
 * ```
 *
 * @module
 */

export * from './PhoneVerification.jsx'
export * from './PhoneVerificationModal.jsx'
export * from './types.js'
