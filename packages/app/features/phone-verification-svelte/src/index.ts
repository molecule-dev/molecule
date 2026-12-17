/**
 * `@molecule/app-phone-verification-svelte` — composable phone number verification
 * status row and two-step SMS OTP modal for Svelte apps on molecule.dev.
 *
 * Pairs with `@molecule/api-phone-verification` + `@molecule/api-phone-verification-sms`
 * (or custom `onRequestCode` / `onConfirmCode` callbacks) and `@molecule/app-locales-phone-verification`.
 *
 * @example
 * ```svelte
 * <script lang="ts">
 *   import { PhoneVerification } from '@molecule/app-phone-verification-svelte'
 *
 *   let {
 *     phone,
 *     verified = false,
 *     onUpdated,
 *   }: {
 *     phone?: string | null
 *     verified?: boolean
 *     onUpdated: (phone: string) => void
 *   } = $props()
 * </script>
 *
 * <PhoneVerification
 *   {phone}
 *   {verified}
 *   requirePasswordOnChange
 *   onVerified={(verifiedPhone) => onUpdated(verifiedPhone)}
 * />
 * ```
 *
 * @module
 */

export { default as PhoneVerification } from './PhoneVerification.svelte'
export { default as PhoneVerificationModal } from './PhoneVerificationModal.svelte'
export * from './types.js'
