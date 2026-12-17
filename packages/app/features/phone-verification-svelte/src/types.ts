/**
 * Type definitions for `@molecule/app-phone-verification-svelte`.
 *
 * @module
 */

import type { Snippet } from 'svelte'

/** Payload sent when requesting a phone verification SMS code. */
export interface PhoneVerificationRequestInput {
  /** User-entered phone number. */
  phone: string
  /** Optional current password when re-authentication is required. */
  currentPassword?: string
  /** Optional two-factor authentication code when re-authentication is required. */
  twoFactorCode?: string
}

/** Optional metadata returned after dispatching a phone verification SMS code. */
export interface PhoneVerificationRequestOutput {
  /** Normalized E.164 phone number returned by the server. */
  phone?: string
  /** Masked phone number for display in the confirmation prompt. */
  maskedPhone?: string
  /** Cooldown in seconds before the resend button becomes active. */
  resendAfterSeconds?: number
}

/** Payload sent when confirming a phone verification SMS code. */
export interface PhoneVerificationConfirmInput {
  /** Verification code entered by the user. */
  code: string
  /** Phone number being verified. */
  phone: string
}

/** Optional metadata returned after confirming a phone verification SMS code. */
export interface PhoneVerificationConfirmOutput {
  /** Verification flag returned by the server. */
  verified?: boolean
  /** Normalized E.164 verified phone number returned by the server. */
  phone?: string
}

/** Props for the `PhoneVerificationModal` component. */
export interface PhoneVerificationModalProps {
  /** Controls whether the verification modal is open. */
  open: boolean
  /** Called when the modal requests to close. */
  onClose: () => void
  /** Initial phone number prefilled when opening the modal. */
  initialPhone?: string
  /** Use the "Change phone number" title instead of "Verify phone number". */
  isChanging?: boolean
  /** Require the user's current password on step 1 (for example when replacing a verified number). */
  requirePassword?: boolean
  /** Require a two-factor code on step 1 (for example when replacing a verified number on a 2FA account). */
  requireTwoFactor?: boolean
  /** Expected number of digits in the verification code. Defaults to `6`. */
  codeLength?: number
  /** Automatically submit step 2 once `codeLength` digits are entered. Defaults to `true`. */
  autoSubmitCode?: boolean
  /** API endpoint used when `onRequestCode` is omitted. Defaults to `'/api/phone-verification/request'`. */
  requestEndpoint?: string
  /** API endpoint used when `onConfirmCode` is omitted. Defaults to `'/api/phone-verification/confirm'`. */
  confirmEndpoint?: string
  /** Custom handler replacing `POST <requestEndpoint>`. */
  onRequestCode?: (
    input: PhoneVerificationRequestInput,
  ) => Promise<PhoneVerificationRequestOutput | void> | PhoneVerificationRequestOutput | void
  /** Custom handler replacing `POST <confirmEndpoint>`. */
  onConfirmCode?: (
    input: PhoneVerificationConfirmInput,
  ) => Promise<PhoneVerificationConfirmOutput | void> | PhoneVerificationConfirmOutput | void
  /** Called with the verified phone number after step 2 succeeds. */
  onVerified?: (phone: string) => void
  /** Classes applied to the modal body wrapper. */
  className?: string
  /** Optional `data-mol-id` attribute applied to the modal body wrapper. */
  dataMolId?: string
  /** Additional composable content rendered inside the modal body. */
  children?: Snippet
}

/** Props for the `PhoneVerification` component. */
export interface PhoneVerificationProps {
  /** Current phone number to display, if any. */
  phone?: string | null
  /** Whether the displayed phone number is verified. */
  verified?: boolean
  /** Require the current password inside the modal when changing an already-verified number. */
  requirePasswordOnChange?: boolean
  /** Require a two-factor code inside the modal when changing an already-verified number. */
  requireTwoFactorOnChange?: boolean
  /** Expected number of digits in the verification code. Defaults to `6`. */
  codeLength?: number
  /** Automatically submit step 2 once `codeLength` digits are entered. Defaults to `true`. */
  autoSubmitCode?: boolean
  /** API endpoint used when `onRequestCode` is omitted. Defaults to `'/api/phone-verification/request'`. */
  requestEndpoint?: string
  /** API endpoint used when `onConfirmCode` is omitted. Defaults to `'/api/phone-verification/confirm'`. */
  confirmEndpoint?: string
  /** Custom handler replacing `POST <requestEndpoint>`. */
  onRequestCode?: (
    input: PhoneVerificationRequestInput,
  ) => Promise<PhoneVerificationRequestOutput | void> | PhoneVerificationRequestOutput | void
  /** Custom handler replacing `POST <confirmEndpoint>`. */
  onConfirmCode?: (
    input: PhoneVerificationConfirmInput,
  ) => Promise<PhoneVerificationConfirmOutput | void> | PhoneVerificationConfirmOutput | void
  /** Called with the verified phone number after confirmation succeeds. */
  onVerified?: (phone: string) => void
  /** Disables the verify/change trigger button. */
  disabled?: boolean
  /** Classes applied to the root wrapper. */
  className?: string
  /** Optional `data-mol-id` attribute applied to the root wrapper. */
  dataMolId?: string
  /** Additional composable content rendered after the status row. */
  children?: Snippet
}
