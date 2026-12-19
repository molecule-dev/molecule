/**
 * Vue auth UI components for molecule.dev.
 *
 * The Vue counterpart of `@molecule/app-auth-ui-react` — the same exports,
 * the same props, and the same rendered DOM for the same input. Exports
 * composable auth forms (`<LoginForm>`, `<SignupForm>`,
 * `<ForgotPasswordForm>`, `<ResetPasswordForm>`), the standard centered layout
 * (`<AuthPageLayout>`, `<AuthFormField>`), and the config-driven
 * `<OAuthButtons>` row.
 *
 * Every form uses Molecule's `<FloatingInput>`, `<Button>`, and `cm.auth*`
 * ClassMap tokens, supports both `email` and `username` identifiers, supports
 * progressive or upfront two-factor authentication, preserves Back navigation,
 * and composes extra app-specific fields or footers via the default slot or
 * `children` prop.
 *
 * @example
 * ```ts
 * import { defineComponent, h } from 'vue'
 * import { AuthPageLayout, LoginForm, OAuthButtons } from '@molecule/app-auth-ui-vue'
 * import { oauthConfig } from './config.js'
 *
 * export const LoginPage = defineComponent({
 *   setup() {
 *     return () =>
 *       h(AuthPageLayout, { heading: 'Log in' }, () => [
 *         h(LoginForm, { twoFactor: 'progressive', redirectTo: '/dashboard' }, () => [
 *           h(OAuthButtons, { oauthConfig }),
 *         ]),
 *       ])
 *   },
 * })
 * ```
 *
 * @remarks
 * All forms accept controlled `identifier` + `onIdentifierChange` props so
 * apps share the entered email/username across Login, Signup, Forgot Password,
 * and Reset Password without coupling this package to any specific storage
 * provider. `<OAuthButtons>` renders `null` when `oauthConfig` yields no
 * providers and owns the `?code&state` callback exchange on the page where it
 * is mounted. Translations come from `@molecule/app-locales-common` and
 * `@molecule/app-locales-oauth-buttons`.
 *
 * @module
 */

export * from './AuthPageLayout.js'
export * from './ForgotPasswordForm.js'
export * from './LoginForm.js'
export * from './OAuthButtons.js'
export * from './ResetPasswordForm.js'
export * from './SignupForm.js'
