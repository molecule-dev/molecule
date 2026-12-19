/**
 * Angular auth UI components — the counterpart of
 * `@molecule/app-auth-ui-react` (the same runtime export names, the same
 * props, and the same rendered DOM for the same input).
 *
 * Exports composable auth forms (`LoginForm`, `SignupForm`,
 * `ForgotPasswordForm`, `ResetPasswordForm`), the standard centered layout
 * (`AuthPageLayout`, `AuthFormField`), and the config-driven `OAuthButtons`
 * row.
 *
 * Every form uses Molecule's `FloatingInput`, `Button`, and `cm.auth*`
 * ClassMap tokens, supports both `email` and `username` identifiers, supports
 * progressive or upfront two-factor authentication, preserves Back navigation,
 * and composes extra app-specific fields or footers via `<ng-content>`.
 *
 * @example
 * ```ts
 * import { Component } from '@angular/core'
 * import { AuthPageLayout, LoginForm, OAuthButtons } from '@molecule/app-auth-ui-angular'
 * import { oauthConfig } from './config'
 *
 * @Component({
 *   selector: 'app-login-page',
 *   standalone: true,
 *   imports: [AuthPageLayout, LoginForm, OAuthButtons],
 *   template: `
 *     <section mol-auth-page-layout heading="Log in">
 *       <div mol-login-form twoFactor="progressive" redirectTo="/dashboard">
 *         <div mol-auth-oauth-buttons [oauthConfig]="config"></div>
 *       </div>
 *     </section>
 *   `,
 * })
 * export class LoginPage {
 *   config = oauthConfig
 * }
 * ```
 *
 * @remarks
 * All forms accept controlled `identifier` + `onIdentifierChange` / `(identifierChange)`
 * so apps share the entered email/username across Login, Signup, Forgot
 * Password, and Reset Password without coupling this package to any specific
 * storage provider. `OAuthButtons` renders nothing when `oauthConfig` yields
 * no providers (the host is detached from the DOM) and owns the `?code&state`
 * callback exchange on the page where it is mounted. Translations come from
 * `@molecule/app-locales-common` and `@molecule/app-locales-oauth-buttons`.
 *
 * @module
 */

export * from './auth-page-layout.component.js'
export * from './forgot-password-form.component.js'
export * from './login-form.component.js'
export * from './oauth-buttons.component.js'
export * from './reset-password-form.component.js'
export * from './signup-form.component.js'
export * from './types.js'
