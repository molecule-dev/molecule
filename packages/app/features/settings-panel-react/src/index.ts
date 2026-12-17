/**
 * `@molecule/app-settings-panel-react` — composable, batteries-included
 * settings panel.
 *
 * `<SettingsContainer onClose={…}>` owns the layout and publishes `onClose`
 * via context; each section component is independent and loads its own data
 * through hooks:
 * - `<AccountSection>` — name/email edit (`PATCH /api/users/:id`), or
 *   configurable `fields` with built-in or custom (`onReauth`) sensitive-field
 *   re-authentication.
 * - `<AppearanceSection>` — dark-mode toggle (`useTheme()`).
 * - `<AuthSection>` — password change (with optional 2FA code via
 *   `requireTwoFactorOnPasswordChange` / `onChangePassword`) + TOTP two-factor
 *   (`POST /api/users/:id/verify-two-factor`, with optional password-gated
 *   setup and mandatory recovery-code acknowledgment via `requireRecoveryAck`).
 * - `<NotificationsSection>` — opt-in web-push toggle, exported from
 *   `@molecule/app-settings-panel-react/notifications` (alongside the
 *   `enablePushOnCurrentDevice` / `disablePushOnCurrentDevice` helpers and
 *   `onEnable` / `onDisable` overrides) so apps without web push do not
 *   install `@molecule/app-push`.
 * - `<BillingSection>` — read-only plan display (`GET /api/billing/status`),
 *   or `<TiersUpgradeSection>` — full Stripe upgrade/cancel flow
 *   (`/api/billing/tiers|checkout|cancel`) supporting `'summary'`, `'cards'`,
 *   or composable `'custom'` JSX children via `useTiersUpgrade()`. Use one or
 *   the other, not both.
 * - `<DevicesSection>` / `<ThisDeviceSection>` — device list + current
 *   device (`GET/PATCH/DELETE /api/devices`), with inline revoke confirmation,
 *   optional built-in rename (`allowRename` / `onRename`), and revoked-row
 *   retention (`keepRevokedVisible`).
 * - `<LogOutDeleteSection>` — sign out + delete account
 *   (`DELETE /api/users/:id`), with awaited `onAfterLogout`, `onLogout` /
 *   `onDelete` overrides, `deletePasswordField`, typed `confirmText`, and
 *   configurable `redirectTo`.
 * Apps compose via JSX children — pick sections, order them, and interleave
 * custom sections built with `<SettingsSection>`.
 *
 * @example
 * ```tsx
 * import {
 *   AccountSection,
 *   AppearanceSection,
 *   AuthSection,
 *   BillingSection,
 *   DevicesSection,
 *   LogOutDeleteSection,
 *   SettingsContainer,
 *   ThisDeviceSection,
 * } from '@molecule/app-settings-panel-react'
 * import { NotificationsSection } from '@molecule/app-settings-panel-react/notifications'
 *
 * function SettingsPanel({ onClose }: { onClose: () => void }) {
 *   return (
 *     <SettingsContainer onClose={onClose}>
 *       <AccountSection />
 *       <AppearanceSection />
 *       <AuthSection />
 *       <NotificationsSection />
 *       <BillingSection />
 *       <DevicesSection />
 *       <ThisDeviceSection />
 *       <LogOutDeleteSection />
 *     </SettingsContainer>
 *   )
 * }
 * ```
 *
 * @remarks
 * - Wiring prereqs: sections need the standard `@molecule/app-react`
 *   provider stack — `<I18nProvider>`, `<HttpProvider>` (authenticated
 *   client), `<AuthProvider>`, `<ThemeProvider>` (AppearanceSection), push +
 *   device providers (NotificationsSection/ThisDeviceSection) — plus a
 *   bonded ClassMap. `<BillingSection>` and `<LogOutDeleteSection>` also
 *   call `useNavigate()` from `@molecule/app-react` and throw outside the
 *   app's `RouterProvider`.
 * - Section components throw if rendered outside `<SettingsContainer>`
 *   (they read its context for `onClose`).
 * - Server contract: the molecule API surface from
 *   `@molecule/api-resource-user`, `@molecule/api-resource-device`,
 *   `@molecule/api-two-factor`, and the billing endpoints
 *   (`/api/billing/*`) wired by the payments stack. Missing read endpoints
 *   degrade gracefully (sections render empty); the mutating actions do not.
 * - Translations: `@molecule/app-locales-settings-panel` companion bond.
 *
 * @module
 */

export * from './AccountSection.js'
export * from './AppearanceSection.js'
export * from './AuthSection.js'
export * from './BillingSection.js'
export * from './context.js'
export * from './DevicesSection.js'
export * from './LogOutDeleteSection.js'
export * from './SettingsContainer.js'
export * from './SettingsSection.js'
export * from './ThisDeviceSection.js'
export * from './TiersUpgradeSection.js'
