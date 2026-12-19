/**
 * Solid auth UI components for molecule.dev — the Solid counterpart of
 * `@molecule/app-auth-ui-react`, with the same export names, the same props
 * (React names), and the same DOM for the same input.
 *
 * Exports composable auth forms (`<LoginForm>`, `<SignupForm>`,
 * `<ForgotPasswordForm>`, `<ResetPasswordForm>`), the standard centered layout
 * (`<AuthPageLayout>`, `<AuthFormField>`), and the config-driven
 * `<OAuthButtons>` row.
 *
 * Every form uses Molecule's `<FloatingInput>`, `<Button>`, and `cm.auth*`
 * ClassMap tokens, supports both `email` and `username` identifiers, supports
 * progressive or upfront two-factor authentication, preserves Back navigation,
 * and composes extra app-specific fields or footers via JSX `children`.
 *
 * @example
 * ```tsx
 * import { AuthPageLayout, LoginForm, OAuthButtons } from '@molecule/app-auth-ui-solid'
 * import { oauthConfig } from './config.js'
 *
 * export function Login() {
 *   return (
 *     <AuthPageLayout heading="Log in">
 *       <LoginForm twoFactor="progressive" redirectTo="/dashboard">
 *         <OAuthButtons oauthConfig={oauthConfig} />
 *       </LoginForm>
 *     </AuthPageLayout>
 *   )
 * }
 * ```
 *
 * @remarks
 * All forms accept controlled `identifier` + `onIdentifierChange` props so
 * apps using `useAuthFormState()` from `@molecule/app-auth-shell-solid` share
 * the entered email/username across Login, Signup, Forgot Password, and Reset
 * Password without coupling this package to any specific storage provider.
 * `<OAuthButtons>` renders `null` when `oauthConfig` yields no providers and
 * owns the `?code&state` callback exchange on the page where it is mounted.
 * Translations come from `@molecule/app-locales-common` and
 * `@molecule/app-locales-oauth-buttons`.
 *
 * @module
 */

export * from './AuthPageLayout.jsx'
export * from './ForgotPasswordForm.jsx'
export * from './LoginForm.jsx'
export * from './OAuthButtons.jsx'
export * from './ResetPasswordForm.jsx'
export * from './SignupForm.jsx'
