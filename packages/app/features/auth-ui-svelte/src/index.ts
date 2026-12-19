/**
 * Svelte auth UI components for molecule.dev — the Svelte counterpart of
 * `@molecule/app-auth-ui-react`, with the same components, the same props and
 * the same rendered DOM.
 *
 * Exports composable auth forms (`<LoginForm>`, `<SignupForm>`,
 * `<ForgotPasswordForm>`, `<ResetPasswordForm>`), the standard centered layout
 * (`<AuthPageLayout>`, `<AuthFormField>`), and the config-driven
 * `<OAuthButtons>` row.
 *
 * Every form uses Molecule's `<FloatingInput>`, `<Button>`, and `cm.auth*`
 * ClassMap tokens, supports both `email` and `username` identifiers, supports
 * progressive or upfront two-factor authentication, preserves Back navigation,
 * and composes extra app-specific fields or footers via Svelte `children`.
 *
 * @example
 * ```svelte
 * <script lang="ts">
 *   import { AuthPageLayout, LoginForm, OAuthButtons } from '@molecule/app-auth-ui-svelte'
 *   import { oauthConfig } from './config.js'
 * </script>
 *
 * <AuthPageLayout heading="Log in">
 *   <LoginForm twoFactor="progressive" redirectTo="/dashboard">
 *     <OAuthButtons {oauthConfig} />
 *   </LoginForm>
 * </AuthPageLayout>
 * ```
 *
 * @remarks
 * All forms accept controlled `identifier` + `onIdentifierChange` props so
 * apps share the entered email/username across Login, Signup, Forgot Password,
 * and Reset Password without coupling this package to any specific storage
 * provider. `<OAuthButtons>` renders nothing when `oauthConfig` yields no
 * providers and owns the `?code&state` callback exchange on the page where it
 * is mounted. Translations come from `@molecule/app-locales-common` and
 * `@molecule/app-locales-oauth-buttons`.
 *
 * @module
 */

export * from './components.js'
export * from './types.js'
