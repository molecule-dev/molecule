/**
 * `@molecule/app-settings-panel-vue` — the Vue counterpart of
 * `@molecule/app-settings-panel-react`: a composable, batteries-included
 * settings panel with the same props (React names), the same DOM for the
 * same input, and the same callbacks and service calls.
 *
 * `<SettingsContainer onClose={…}>` owns the layout and publishes `onClose`
 * via Vue injection; each section component is independent and loads its own
 * data through `@molecule/app-vue` composables:
 * - `<AccountSection>` — name/email edit (`PATCH /api/users/:id`), or
 *   configurable `fields` with built-in or custom (`onReauth`) sensitive-field
 *   re-authentication.
 * - `<AppearanceSection>` — dark-mode toggle (`useTheme()`).
 * - `<AuthSection>` — password change (with optional 2FA code via
 *   `requireTwoFactorOnPasswordChange` / `onChangePassword`) + TOTP two-factor
 *   (`POST /api/users/:id/verify-two-factor`, with optional password-gated
 *   setup and mandatory recovery-code acknowledgment via `requireRecoveryAck`).
 * - `<NotificationsSection>` — opt-in web-push toggle, exported from
 *   `@molecule/app-settings-panel-vue/notifications` (alongside the
 *   `enablePushOnCurrentDevice` / `disablePushOnCurrentDevice` helpers and
 *   `onEnable` / `onDisable` overrides) so apps without web push do not
 *   install `@molecule/app-push`.
 * - `<BillingSection>` — read-only plan display (`GET /api/billing/status`),
 *   or `<TiersUpgradeSection>` — full Stripe upgrade/cancel flow
 *   (`/api/billing/tiers|checkout|cancel`) supporting `'summary'`, `'cards'`,
 *   or composable `'custom'` slot/children via `useTiersUpgrade()`. Use one or
 *   the other, not both.
 * - `<DevicesSection>` / `<ThisDeviceSection>` — device list + current
 *   device (`GET/PATCH/DELETE /api/devices`), with inline revoke confirmation,
 *   optional built-in rename (`allowRename` / `onRename`), and revoked-row
 *   retention (`keepRevokedVisible`).
 * - `<LogOutDeleteSection>` — sign out + delete account
 *   (`DELETE /api/users/:id`), with awaited `onAfterLogout`, `onLogout` /
 *   `onDelete` overrides, `deletePasswordField`, typed `confirmText`, and
 *   configurable `redirectTo`.
 * - `<SettingsSection>` renders custom settings with an optional heading and description.
 *
 * Each section accepts a default slot or `children` prop after its built-in content.
 * Pass `className` to style the section root.
 *
 * @example
 * ```ts
 * import { createApp, defineComponent, h } from 'vue'
 * import {
 *   AccountSection,
 *   AppearanceSection,
 *   AuthSection,
 *   BillingSection,
 *   DevicesSection,
 *   LogOutDeleteSection,
 *   SettingsContainer,
 *   ThisDeviceSection,
 *   TiersUpgradeSection,
 * } from '@molecule/app-settings-panel-vue'
 * import { NotificationsSection } from '@molecule/app-settings-panel-vue/notifications'
 *
 * const SettingsPanel = defineComponent({
 *   props: { onClose: { type: Function, required: true } },
 *   setup(props) {
 *     return () =>
 *       h(SettingsContainer, { onClose: props.onClose }, {
 *         default: () => [
 *           h(AccountSection),
 *           h(AppearanceSection),
 *           h(AuthSection),
 *           h(NotificationsSection),
 *           h(BillingSection),
 *           h(DevicesSection),
 *           h(ThisDeviceSection),
 *           h(LogOutDeleteSection),
 *         ],
 *       })
 *   },
 * })
 *
 * createApp(SettingsPanel).mount('#app')
 * ```
 *
 * @remarks
 * - Wiring prereqs: sections need the standard `@molecule/app-vue` plugin
 *   stack — `moleculePlugin` installed with `i18n`, `http` (authenticated
 *   client), `auth`, `theme` (AppearanceSection), and the push + device
 *   providers bonded (`@molecule/app-push` / `@molecule/app-device`,
 *   NotificationsSection/ThisDeviceSection) — plus a bonded ClassMap.
 *   `<BillingSection>` and `<LogOutDeleteSection>` also navigate through the
 *   binding's `useRouter()` and throw outside it.
 * - Section components throw if rendered outside `<SettingsContainer>`
 *   (they read its injection for `onClose`).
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
export * from './types.js'
