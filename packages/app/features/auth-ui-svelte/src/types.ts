/**
 * Public types for `@molecule/app-auth-ui-svelte`.
 *
 * @module
 */

import type { Snippet } from 'svelte'

import type { UseOAuthConfig } from '@molecule/app-svelte'

/** How the two-factor token field is displayed in auth forms. */
export type TwoFactorDisplayMode = 'none' | 'progressive' | 'always'

/** Props for {@link AuthPageLayout}. */
export interface AuthPageLayoutProps {
  /**
   * Optional page heading (`<h1>`). Rendered screen-reader-only (`cm.srOnly`)
   * by default so auth forms stay clean and minimal without a redundant title
   * above the fields; set {@link showHeading} to `true` to display it visually.
   */
  heading?: string
  /** Display {@link heading} visually instead of screen-reader-only. Defaults to `false`. */
  showHeading?: boolean
  /** Optional subtitle rendered below the heading. */
  subheading?: string
  /** Extra classes applied to the outer centered section. */
  className?: string
  /** Extra classes applied to the inner form wrapper. */
  wrapperClassName?: string
  /** Optional `data-mol-id` attribute on the outer section. */
  dataMolId?: string
  /** Form and supporting auth content (e.g. `<LoginForm />`, `<OAuthButtons />`). */
  children?: Snippet | string
}

/** Props for {@link AuthFormField}. */
export interface AuthFormFieldProps {
  /** Extra classes merged onto the field spacing wrapper (`cm.authField`). */
  className?: string
  /** Field input and optional helper text. */
  children?: Snippet | string
}

/** Values passed to {@link LoginFormProps.onSubmit}. */
export interface LoginFormValues {
  /** Trimmed identifier (email or username depending on `identifierMode`). */
  identifier: string
  /** Entered password. */
  password: string
  /** Trimmed two-factor or recovery code (empty string when omitted). */
  twoFactorToken: string
}

/** Optional outcome returned by a custom {@link LoginFormProps.onSubmit} handler. */
export interface LoginFormResult {
  /** Set `true` when the server requests a two-factor code before completing login. */
  twoFactorRequired?: boolean
}

/** Props for {@link LoginForm}. */
export interface LoginFormProps {
  /** Whether the identifier field is an `'email'` (default) or `'username'`. */
  identifierMode?: 'email' | 'username'
  /** Controlled identifier value (for cross-view state such as `useAuthFormState`). */
  identifier?: string
  /** Initial identifier value when uncontrolled. */
  defaultIdentifier?: string
  /** Called whenever the identifier input changes. */
  onIdentifierChange?: (value: string) => void
  /** Called when the identifier input loses focus. */
  onIdentifierBlur?: () => void
  /** Floating label / placeholder for the identifier input. */
  identifierPlaceholder?: string
  /** Focus the identifier input on mount. Defaults to `false`. */
  identifierAutoFocus?: boolean
  /** Floating label / placeholder for the password input. */
  passwordPlaceholder?: string
  /** Focus the password input on mount (useful when identifier is prefilled). */
  passwordAutoFocus?: boolean
  /**
   * Two-factor field behavior:
   * - `'progressive'` (default): reveal the field when the server challenges with 2FA.
   * - `'always'`: always show the optional two-factor field upfront.
   * - `'none'`: never render a two-factor field.
   */
  twoFactor?: TwoFactorDisplayMode
  /** Floating label / placeholder for the two-factor input. */
  twoFactorPlaceholder?: string
  /** Maximum characters accepted in the two-factor input (supports recovery codes). */
  twoFactorMaxLength?: number
  /** Route for the secondary Sign Up button. Defaults to `'/signup'`. */
  signUpTo?: string
  /** Optional click callback replacing router navigation on the Sign Up button. */
  onSignUp?: () => void
  /** Label for the Sign Up button. Defaults to `t('auth.login.signUp')`. */
  signUpLabel?: string
  /** Whether to show the Sign Up button beside Log In. Defaults to `true`. */
  showSignUp?: boolean
  /** Route for the "Forgot password?" link. Defaults to `'/forgot-password'`. */
  forgotPasswordTo?: string
  /** Optional click callback replacing router navigation on "Forgot password?". */
  onForgotPassword?: () => void
  /** Label for the "Forgot password?" link. Defaults to `t('auth.login.forgotPassword')`. */
  forgotPasswordLabel?: string
  /** Whether to show the "Forgot password?" link under the form. Defaults to `true`. */
  showForgotPassword?: boolean
  /** Submit button label. Defaults to `t('auth.login.logIn')`. */
  submitLabel?: string
  /** Pending submit button label. Defaults to `t('auth.login.loggingIn')`. */
  submittingLabel?: string
  /** Additional condition that disables the submit button. */
  submitDisabled?: boolean
  /** Optional DOM id for the identifier input. Defaults to `'login-username'` or `'login-email'`. */
  identifierId?: string
  /** Optional DOM id for the password input. Defaults to `'login-password'`. */
  passwordId?: string
  /** Optional DOM id for the two-factor input. Defaults to `'login-two-factor'`. */
  twoFactorId?: string
  /** Disable native browser constraint validation (useful with custom `onSubmit` validation). */
  noValidate?: boolean
  /** Highlight a specific field with `aria-invalid="true"`. */
  invalidField?: 'identifier' | 'password' | 'twoFactor' | ''
  /** External error banner (e.g. an OAuth callback failure passed via router state). */
  externalError?: string | null
  /** Custom error formatter for rejected submissions. */
  formatError?: (error: unknown) => string
  /**
   * Custom submit handler. When omitted, submits through `@molecule/app-svelte`'s
   * `useLogin()` hook.
   */
  onSubmit?: (values: LoginFormValues) => Promise<LoginFormResult | void>
  /** Called after login succeeds (before optional `redirectTo` navigation). */
  onSuccess?: () => void | Promise<void>
  /**
   * Destination navigated to after successful login when `onSuccess` is not
   * managing navigation. Defaults to `'/'`; pass `null` to skip navigation.
   */
  redirectTo?: string | null
  /** Extra classes merged onto the outer wrapper. */
  className?: string
  /** Optional `data-mol-id` attribute on the outer wrapper. */
  dataMolId?: string
  /** Composable content rendered beneath the form (e.g. `<OAuthButtons />` or footer links). */
  children?: Snippet | string
}

/** Values passed to {@link SignupFormProps.onSubmit}. */
export interface SignupFormValues {
  /** Trimmed identifier (email or username depending on `identifierMode`). */
  identifier: string
  /** Entered password. */
  password: string
  /** Trimmed display name when `showName` is enabled. */
  name: string
}

/** Props for {@link SignupForm}. */
export interface SignupFormProps {
  /** Whether the identifier field is an `'email'` (default) or `'username'`. */
  identifierMode?: 'email' | 'username'
  /** Controlled identifier value (for cross-view state such as `useAuthFormState`). */
  identifier?: string
  /** Initial identifier value when uncontrolled. */
  defaultIdentifier?: string
  /** Called whenever the identifier input changes. */
  onIdentifierChange?: (value: string) => void
  /** Called when the identifier input loses focus. */
  onIdentifierBlur?: () => void
  /** Floating label / placeholder for the identifier input. */
  identifierPlaceholder?: string
  /** Focus the identifier input on mount. Defaults to `false`. */
  identifierAutoFocus?: boolean
  /** Floating label / placeholder for the password input. */
  passwordPlaceholder?: string
  /** Focus the password input on mount (useful when identifier is prefilled). */
  passwordAutoFocus?: boolean
  /** Minimum password length enforced by the input and hint. Defaults to `8`. */
  minPasswordLength?: number
  /** Whether to show the minimum password length hint under the password field. Defaults to `false`. */
  showPasswordHint?: boolean
  /** Whether to show the optional Name field. Defaults to `true`. */
  showName?: boolean
  /** Floating label / placeholder for the Name input. */
  namePlaceholder?: string
  /** Route for the secondary Back button. Defaults to `'/login'`. */
  backTo?: string
  /** Optional click callback replacing router navigation on the Back button. */
  onBack?: () => void
  /** Whether to show the Back button beside the submit button. Defaults to `true`. */
  showBack?: boolean
  /** Submit button label. Defaults to `t('auth.signup.signUp')`. */
  submitLabel?: string
  /** Pending submit button label. Defaults to `t('auth.signup.signingUp')`. */
  submittingLabel?: string
  /** Additional condition that disables the submit button (e.g. unsolved captcha). */
  submitDisabled?: boolean
  /** Optional DOM id for the identifier input. Defaults to `'signup-username'` or `'signup-email'`. */
  identifierId?: string
  /** Optional DOM id for the password input. Defaults to `'signup-password'`. */
  passwordId?: string
  /** Disable native browser constraint validation (useful with custom `onSubmit` validation). */
  noValidate?: boolean
  /** Highlight a specific field with `aria-invalid="true"`. */
  invalidField?: 'identifier' | 'password' | 'name' | ''
  /** External error message shown below the button row. */
  externalError?: string | null
  /** Custom error formatter for rejected submissions. */
  formatError?: (error: unknown) => string
  /**
   * Custom submit handler. When omitted, submits through `@molecule/app-svelte`'s
   * `useSignup()` hook.
   */
  onSubmit?: (values: SignupFormValues) => Promise<void>
  /** Called after signup succeeds (before optional `redirectTo` navigation). */
  onSuccess?: () => void | Promise<void>
  /**
   * Destination navigated to after successful signup. Defaults to `'/'`; pass
   * `null` to skip navigation.
   */
  redirectTo?: string | null
  /** Extra classes merged onto the outer wrapper. */
  className?: string
  /** Optional `data-mol-id` attribute on the outer wrapper. */
  dataMolId?: string
  /**
   * Composable extra fields or widgets rendered inside the form right before
   * the button row (e.g. plan `<Select>`, first/last name `<FloatingInput>`,
   * backup email, or captcha gate).
   */
  children?: Snippet | string
}

/** Values passed to {@link ForgotPasswordFormProps.onSubmit}. */
export interface ForgotPasswordFormValues {
  /** Trimmed identifier (email or username depending on `identifierMode`). */
  identifier: string
}

/** Props for {@link ForgotPasswordForm}. */
export interface ForgotPasswordFormProps {
  /** Whether the primary field is an `'email'` (default) or `'username'`. */
  identifierMode?: 'email' | 'username'
  /** Controlled identifier value (for cross-view state such as `useAuthFormState`). */
  identifier?: string
  /** Initial identifier value when uncontrolled. */
  defaultIdentifier?: string
  /** Called whenever the identifier input changes. */
  onIdentifierChange?: (value: string) => void
  /** Called when the identifier input loses focus. */
  onIdentifierBlur?: () => void
  /** Floating label / placeholder for the identifier input. */
  identifierPlaceholder?: string
  /** Whether the identifier field is natively required. Defaults to `true`. */
  identifierRequired?: boolean
  /** Focus the identifier input on mount. Defaults to `false`. */
  identifierAutoFocus?: boolean
  /** Route for the Back button. Defaults to `'/login'`. */
  backTo?: string
  /** Optional click callback replacing router navigation on the Back button. */
  onBack?: () => void
  /** Whether to show the Back button beside Submit and in the post-submit view. Defaults to `true`. */
  showBack?: boolean
  /** Route for the post-submit Continue button. Defaults to `'/reset-password'`. */
  continueTo?: string
  /** Whether to show the Continue button after submission. Defaults to `true`. */
  showContinue?: boolean
  /** Submit button label. Defaults to `t('common.submit')`. */
  submitLabel?: string
  /** Pending submit button label. Defaults to `t('auth.forgotPassword.submitting')`. */
  submittingLabel?: string
  /** Confirmation text shown once the reset request succeeds. */
  successMessage?: string
  /** Optional DOM id for the identifier input. Defaults to `'forgot-username'` or `'forgot-email'`. */
  identifierId?: string
  /** Disable native browser constraint validation (useful with custom `onSubmit` validation). */
  noValidate?: boolean
  /** Custom error formatter for rejected submissions. */
  formatError?: (error: unknown) => string
  /**
   * Custom submit handler. When omitted, submits through `@molecule/app-svelte`'s
   * `usePasswordReset().requestReset({ email: identifier })`.
   */
  onSubmit?: (values: ForgotPasswordFormValues) => Promise<void>
  /** Extra classes merged onto the outer wrapper. */
  className?: string
  /** Optional `data-mol-id` attribute on the outer wrapper. */
  dataMolId?: string
  /**
   * Composable extra fields rendered inside the form before the button row
   * (e.g. an alternate backup-email `<FloatingInput>`).
   */
  children?: Snippet | string
}

/** Values passed to {@link ResetPasswordFormProps.onSubmit}. */
export interface ResetPasswordFormValues {
  /** Trimmed identifier (email or username depending on `identifierMode`). */
  identifier: string
  /** Trimmed one-time password reset token. */
  token: string
  /** New password entered by the user. */
  password: string
  /** Trimmed two-factor or recovery code (empty string when omitted). */
  twoFactorToken: string
}

/** Props for {@link ResetPasswordForm}. */
export interface ResetPasswordFormProps {
  /** Whether the identifier field is an `'email'` (default) or `'username'`. */
  identifierMode?: 'email' | 'username'
  /** Whether to show the identifier input. Defaults to `true`. */
  showIdentifier?: boolean
  /** Controlled identifier value (for cross-view state such as `useAuthFormState`). */
  identifier?: string
  /** Initial identifier value when uncontrolled. */
  defaultIdentifier?: string
  /** Called whenever the identifier input changes. */
  onIdentifierChange?: (value: string) => void
  /** Called when the identifier input loses focus. */
  onIdentifierBlur?: () => void
  /** Floating label / placeholder for the identifier input. */
  identifierPlaceholder?: string
  /** Focus the identifier input on mount. Defaults to `false`. */
  identifierAutoFocus?: boolean
  /** Whether to show the reset token input (hide when supplied via email link). Defaults to `true`. */
  showToken?: boolean
  /** Initial reset token (typically read from `?token=` or `?passwordResetToken=`). */
  initialToken?: string
  /** Floating label / placeholder for the token input. */
  tokenPlaceholder?: string
  /** Floating label / placeholder for the new-password input. */
  passwordPlaceholder?: string
  /** Focus the new-password input on mount. Defaults to `false`. */
  passwordAutoFocus?: boolean
  /** Minimum password length enforced by the input and hint. Defaults to `8`. */
  minPasswordLength?: number
  /** Whether to show the minimum password length hint under the password field. Defaults to `false`. */
  showPasswordHint?: boolean
  /**
   * Two-factor field behavior:
   * - `'progressive'` (default): reveal the field if the server challenges for 2FA.
   * - `'always'`: always show the optional two-factor field upfront.
   * - `'none'`: never render a two-factor field.
   */
  twoFactor?: TwoFactorDisplayMode
  /** Floating label / placeholder for the two-factor input. */
  twoFactorPlaceholder?: string
  /** Maximum characters accepted in the two-factor input (supports recovery codes). */
  twoFactorMaxLength?: number
  /** Route for the Back button. Defaults to `'/login'`. */
  backTo?: string
  /** Optional click callback replacing router navigation on the Back button. */
  onBack?: () => void
  /** Whether to show the Back button beside Submit. Defaults to `true`. */
  showBack?: boolean
  /** Submit button label. Defaults to `t('auth.resetPassword.submit')`. */
  submitLabel?: string
  /** Pending submit button label. Defaults to `t('auth.resetPassword.loggingIn')`. */
  submittingLabel?: string
  /** Confirmation text shown when `redirectTo` is `null` and reset finishes in-place. */
  successMessage?: string
  /** Optional DOM id for the identifier input. Defaults to `'reset-username'` or `'reset-email'`. */
  identifierId?: string
  /** Optional DOM id for the password input. Defaults to `'reset-password'`. */
  passwordId?: string
  /** Optional DOM id for the two-factor input. Defaults to `'reset-two-factor'`. */
  twoFactorId?: string
  /** Disable native browser constraint validation (useful with custom `onSubmit` validation). */
  noValidate?: boolean
  /** Highlight a specific field with `aria-invalid="true"`. */
  invalidField?: 'identifier' | 'password' | 'twoFactor' | ''
  /** Custom error formatter for rejected submissions. */
  formatError?: (error: unknown) => string
  /**
   * Custom submit handler. When omitted, calls `confirmReset` followed by
   * `login` via `@molecule/app-svelte`.
   */
  onSubmit?: (values: ResetPasswordFormValues) => Promise<{ twoFactorRequired?: boolean } | void>
  /** Called after password reset succeeds (before optional `redirectTo` navigation). */
  onSuccess?: () => void | Promise<void>
  /**
   * Destination navigated to after successful reset. Defaults to `'/'`; pass
   * `null` to skip navigation and show `successMessage`.
   */
  redirectTo?: string | null
  /** Extra classes merged onto the outer wrapper. */
  className?: string
  /** Optional `data-mol-id` attribute on the outer wrapper. */
  dataMolId?: string
  /** Composable extra fields rendered inside the form before the button row. */
  children?: Snippet | string
}

/** Props for {@link OAuthButtons}. */
export interface OAuthButtonsProps {
  /** The app's OAuth config (`oauthConfig` in its `config.ts`), passed to `useOAuth()`. */
  oauthConfig: UseOAuthConfig
  /** Extra class applied to the outer wrapper. */
  className?: string
  /** Icon size in pixels. Defaults to 30. */
  iconSize?: number
  /** Logo color mode — `'brand'` (default, official multi-color) or `'mono'`. */
  iconMode?: 'brand' | 'mono'
  /** When true, render the provider label text next to the logo. */
  showLabels?: boolean
  /** Override the default "or continue with" divider text. */
  dividerKey?: string
  dividerDefault?: string
  /**
   * Called after a successful OAuth login (the session is already
   * established) — e.g. `() => navigate('/dashboard')`.
   */
  onSuccess?: () => void
  /**
   * Called when the OAuth callback exchange fails. The (already visible)
   * inline error message is passed through for hosts that also want to
   * surface it elsewhere.
   */
  onError?: (error: string) => void
  /** Content rendered under the provider buttons (a terms note, an SSO link, …). */
  children?: Snippet
}
