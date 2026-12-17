/**
 * Translation key union and dictionary type for `@molecule/app-locales-phone-verification`.
 *
 * @module
 */

/** Every translation key carried by `@molecule/app-locales-phone-verification`. */
export type PhoneVerificationTranslationKey =
  | 'phoneVerification.title'
  | 'phoneVerification.label'
  | 'phoneVerification.notSet'
  | 'phoneVerification.verified'
  | 'phoneVerification.unverified'
  | 'phoneVerification.verify'
  | 'phoneVerification.change'
  | 'phoneVerification.modalTitle'
  | 'phoneVerification.changeModalTitle'
  | 'phoneVerification.phoneLabel'
  | 'phoneVerification.phonePlaceholder'
  | 'phoneVerification.phoneHelp'
  | 'phoneVerification.currentPasswordLabel'
  | 'phoneVerification.twoFactorCodeLabel'
  | 'phoneVerification.sendCode'
  | 'phoneVerification.sending'
  | 'phoneVerification.codeSentTo'
  | 'phoneVerification.codeLabel'
  | 'phoneVerification.codePlaceholder'
  | 'phoneVerification.confirmCode'
  | 'phoneVerification.verifying'
  | 'phoneVerification.resendCode'
  | 'phoneVerification.resendIn'
  | 'phoneVerification.back'
  | 'phoneVerification.cancel'
  | 'phoneVerification.phoneRequired'
  | 'phoneVerification.passwordRequired'
  | 'phoneVerification.twoFactorRequired'
  | 'phoneVerification.codeRequired'
  | 'phoneVerification.requestFailed'
  | 'phoneVerification.confirmFailed'

/** A complete dictionary for `@molecule/app-locales-phone-verification`. */
export type PhoneVerificationTranslations = Record<PhoneVerificationTranslationKey, string>
