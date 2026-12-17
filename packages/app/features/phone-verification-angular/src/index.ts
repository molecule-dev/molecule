/**
 * `@molecule/app-phone-verification-angular` — composable phone number verification
 * status row and two-step SMS OTP modal for Angular apps on molecule.dev.
 *
 * Pairs with `@molecule/api-phone-verification` + `@molecule/api-phone-verification-sms`
 * (or custom `onRequestCode` / `onConfirmCode` callbacks) and `@molecule/app-locales-phone-verification`.
 *
 * @example
 * ```ts
 * import { Component, Input } from '@angular/core'
 * import { PhoneVerification } from '@molecule/app-phone-verification-angular'
 *
 * @Component({
 *   selector: 'app-account-phone',
 *   standalone: true,
 *   imports: [PhoneVerification],
 *   template: `
 *     <mol-phone-verification
 *       [phone]="phone"
 *       [verified]="verified"
 *       [requirePasswordOnChange]="true"
 *       [onVerified]="handleVerified"
 *     />
 *   `,
 * })
 * export class AccountPhone {
 *   @Input() phone?: string | null
 *   @Input() verified = false
 *   readonly handleVerified = (verifiedPhone: string): void => {
 *     this.phone = verifiedPhone
 *     this.verified = true
 *   }
 * }
 * ```
 *
 * @module
 */

export * from './phone-verification.component.js'
export * from './phone-verification-modal.component.js'
export * from './types.js'
