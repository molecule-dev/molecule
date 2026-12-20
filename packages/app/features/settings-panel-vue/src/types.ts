/**
 * Types for the Vue settings panel.
 *
 * @module
 */

import type { VNodeChild } from 'vue'

import type { AccountField } from './AccountSection.js'
import type { ChangePasswordInput, TwoFactorResult, TwoFactorSetup } from './AuthSection.js'
import type { DeleteAccountInput } from './LogOutDeleteSection.js'
import type { PushToggleOutcome } from './NotificationsSection.js'
import type { Tier, TierPrice, TiersUpgradeLayout } from './TiersUpgradeSection.js'

interface SectionContentProps {
  /** Optional `data-mol-id` attribute applied to the root section element. */
  dataMolId?: string
  /** Content to render inside the section after its built-in content. */
  children?: VNodeChild
  /** Additional classes on the section root. */
  className?: string
}

/** Shared visual & collapsible props supported by every settings section. */
export interface SettingsSectionCollapsibleProps {
  /** Visual framing: bordered rounded card (`'card'`, default) or unboxed (`'plain'`). */
  variant?: 'card' | 'plain'
  /** Render the section heading as an expand/collapse toggle. Defaults to `false`. */
  collapsible?: boolean
  /** Initial expanded state when `collapsible` is `true` and uncontrolled. Defaults to `true`. */
  defaultOpen?: boolean
  /** Controlled expanded state when `collapsible` is `true`. */
  open?: boolean
  /** Called when the user toggles a collapsible section. */
  onOpenChange?: (open: boolean) => void
  /** Optional one-line muted state summary shown under the header while collapsed. */
  summary?: string
}

/** Props for a custom settings section. */
export interface SettingsSectionProps extends SectionContentProps, SettingsSectionCollapsibleProps {
  /** The optional section heading. */
  title?: string
  /** Optional id for the heading element; also wired as `aria-labelledby` on the section. */
  headingId?: string
  /** The optional text below the heading. */
  description?: string
  /** Identifier attached to the section as `data-mol-id`. */
  dataMolId?: string
}

/** Props for the account fields. */
export interface AccountSectionProps extends SectionContentProps, SettingsSectionCollapsibleProps {
  /** Show the built-in name field (ignored when `fields` is supplied). Defaults to true. */
  showName?: boolean
  /** Show the built-in email field (ignored when `fields` is supplied). Defaults to true. */
  showEmail?: boolean
  /**
   * Custom profile fields replacing the built-in name/email inputs while
   * participating in validation, save state, and sensitive-field re-authentication.
   */
  fields?: readonly AccountField[]
  /** Initial values for `fields` (falls back to matching string fields on `useAuth().user`). */
  initialValues?: Record<string, string>
  /**
   * When `fields` is provided, controls whether changes save on form submit
   * (`'submit'`, default) or on field blur (`'blur'`).
   */
  saveMode?: 'blur' | 'submit'
  /**
   * Custom save handler receiving the submitted field values (plus any
   * re-authentication credentials returned by `onReauth` or the built-in modal).
   */
  onSave?: (patch: Record<string, unknown>) => void | Promise<void>
  /**
   * Custom re-authentication hook invoked when any `sensitive: true` field
   * changes. Return `null` to cancel the save, or an object of credentials to
   * merge into the save payload.
   */
  onReauth?: (
    changedSensitiveFields: string[],
    patch: Record<string, string>,
  ) => Promise<Record<string, unknown> | null>
  /** Include a two-factor code field in the built-in re-authentication modal. Defaults to false. */
  reauthTwoFactor?: boolean
}

/** Props for the appearance section. */
export type AppearanceSectionProps = SectionContentProps & SettingsSectionCollapsibleProps

/** A user's registered device (subset rendered in the settings list). */
export interface Device {
  /** The device row's id (names the revoke request URL). */
  id: string
  /** The device's display name (a blank name falls back to the platform). */
  name: string
  /** The device's platform label. */
  platform: string
  /** When the device was last seen, as the API renders it. */
  lastSeen?: string
  /** `true` for the device making the current request (the API marks it). */
  isCurrent?: boolean
}

/** Props for `AuthSection`. Same name and meaning as the React component's. */
export interface AuthSectionProps extends SectionContentProps, SettingsSectionCollapsibleProps {
  /**
   * Show the two-factor row. Set false when the API has no two-factor provider
   * (no `POST /users/:id/verify-two-factor` route). Default true. Bound in a template as
   * `:two-factor="false"`.
   */
  twoFactor?: boolean
  /** Optional controlled two-factor status; when omitted, reads `GET /api/users/me`. */
  twoFactorEnabled?: boolean
  /**
   * Require the current password alongside the authenticator code on enable or
   * disable. Defaults to false (so enable does not ask for the password twice
   * when setup already verified it). Override per action with
   * `requirePasswordForTwoFactorEnable` / `requirePasswordForTwoFactorDisable` /
   * `requirePasswordForTwoFactorRegenerate`.
   */
  requirePasswordForTwoFactor?: boolean
  /**
   * Require the current password alongside the authenticator code when enabling
   * two-factor authentication. Defaults to `requirePasswordForTwoFactor` (`false`).
   */
  requirePasswordForTwoFactorEnable?: boolean
  /**
   * Require the current password alongside the authenticator code when disabling
   * two-factor authentication. Defaults to `true` (matching `@molecule/api-resource-user`).
   */
  requirePasswordForTwoFactorDisable?: boolean
  /**
   * Require the current password alongside the authenticator code when regenerating
   * recovery codes. Defaults to `requirePasswordForTwoFactorDisable` (`true`).
   */
  requirePasswordForTwoFactorRegenerate?: boolean
  /**
   * Require the current password before initiating two-factor setup
   * (`{ action: 'setup', password }`). Defaults to `true` (matching `@molecule/api-resource-user`).
   */
  requirePasswordForTwoFactorSetup?: boolean
  /**
   * Show a button to regenerate single-use recovery codes when two-factor
   * authentication is enabled (`{ action: 'regenerate', token, password? }`).
   * Defaults to `true` when `onTwoFactorRegenerate` is provided, otherwise `false`.
   */
  allowRegenerateRecoveryCodes?: boolean
  /**
   * Automatically submit the two-factor enable or disable form as soon as a
   * 6-digit numeric code is entered (and the password is filled when required).
   * Defaults to false.
   */
  autoSubmitTwoFactorCode?: boolean
  /**
   * Minimum length required for a new password in the Change Password modal.
   * When set, shorter passwords fail inline before submitting.
   */
  minPasswordLength?: number
  /**
   * Require the user to check an acknowledgment checkbox before the
   * recovery-codes modal can be closed. Defaults to false.
   */
  requireRecoveryAck?: boolean
  /** Filename used when downloading recovery codes. Defaults to `'recovery-codes.txt'`. */
  recoveryCodesFilename?: string
  /**
   * Require a two-factor code when changing password. Pass `true` to always
   * require it, or `'when-enabled'` to require it whenever two-factor
   * authentication is enabled. Defaults to false.
   */
  requireTwoFactorOnPasswordChange?: boolean | 'when-enabled'
  /**
   * Custom password-change handler replacing `useChangePassword().changePassword`.
   * Receives `{ currentPassword, newPassword, twoFactorCode? }`.
   */
  onChangePassword?: (input: ChangePasswordInput) => void | Promise<void>
  /** Custom two-factor setup handler replacing `POST /api/users/:id/verify-two-factor { action: 'setup' }`. */
  onTwoFactorSetup?: (input: { password?: string }) => Promise<TwoFactorSetup>
  /** Custom two-factor enable handler replacing `POST /api/users/:id/verify-two-factor { action: 'enable' }`. */
  onTwoFactorEnable?: (input: {
    token: string
    password?: string
  }) => Promise<TwoFactorResult | void>
  /** Custom two-factor disable handler replacing `POST /api/users/:id/verify-two-factor { action: 'disable' }`. */
  onTwoFactorDisable?: (input: { token: string; password?: string }) => Promise<void>
  /** Custom recovery-code regeneration handler replacing `POST /api/users/:id/verify-two-factor { action: 'regenerate' }`. */
  onTwoFactorRegenerate?: (input: {
    token: string
    password?: string
  }) => Promise<TwoFactorResult | void>
  /** Receives the server's response body after successful enrollment. */
  onTwoFactorEnabled?: (result: unknown) => void
  /** Receives the server's response body after successful recovery-code regeneration. */
  onTwoFactorRegenerated?: (result: unknown) => void
}

/** Props for the billing summary section. */
export interface BillingSectionProps extends SectionContentProps, SettingsSectionCollapsibleProps {
  /** Fallback plan label when the status endpoint is unavailable. */
  plan?: string
  /** The app's page for choosing a plan, which the Upgrade button opens. */
  upgradeTo: string
}

/** Props for the sign-out and account deletion section. */
export interface LogOutDeleteSectionProps extends SectionContentProps {
  /** Awaited before an explicit sign-out. Reject to cancel it. */
  onBeforeLogout?: () => Promise<void> | void
  /**
   * Replaces the default `auth.logout()` call (for example, when another tab
   * already replaced the session and the caller wants to clear local state
   * without revoking the other tab's session).
   */
  onLogout?: () => Promise<void> | void
  /** Awaited after an explicit sign-out succeeds, before closing the panel and navigating. */
  onAfterLogout?: () => Promise<void> | void
  /** Route navigated to after signing out or deleting the account. Defaults to `'/login'`. */
  redirectTo?: string
  /** Show the delete-account trigger and modal. Defaults to `true`. */
  showDelete?: boolean
  /** Awaited before requesting account deletion. Reject or dismiss the dialog to cancel it. */
  onBeforeDelete?: () => Promise<void> | void
  /** Replaces the default `DELETE /api/users/:id` request. */
  onDelete?: (input: DeleteAccountInput) => Promise<void> | void
  /** Awaited after account deletion and session cleanup succeed, before closing the panel and navigating. */
  onAfterDelete?: () => Promise<void> | void
  /** Field name sent for the password in the default delete payload. Defaults to `'password'`. */
  deletePasswordField?: string
  /** Require the user to type this exact string (for example, their username) before deleting. */
  confirmText?: string
  /** Label for the typed-confirmation input when `confirmText` is set. */
  confirmLabel?: string
  /** Error shown when the typed confirmation does not match `confirmText`. */
  confirmMismatchMessage?: string
  /** Normalizer applied to both the typed input and `confirmText` before comparing. Defaults to `.trim()`. */
  confirmNormalizer?: (value: string) => string
  /** Require and send a two-factor code when the account deletion endpoint verifies it. */
  requireTwoFactorOnDelete?: boolean
}

/** Props for the push notifications section. */
export interface NotificationsSectionProps
  extends SectionContentProps, SettingsSectionCollapsibleProps {
  /** Optional controlled enabled state; skips the initial device status fetch when set. */
  enabled?: boolean
  /** Custom initial status loader replacing `readCurrentDevicePushEnabled(http)`. */
  loadEnabled?: () => Promise<boolean>
  /** Custom enable handler replacing `enablePushOnCurrentDevice(...)` (for example, account-ownership reconciliation). */
  onEnable?: () => Promise<PushToggleOutcome>
  /** Custom disable handler replacing `disablePushOnCurrentDevice(...)`. */
  onDisable?: () => Promise<PushToggleOutcome>
  /** Hide the section when the browser lacks Push/Notification APIs. Defaults to `false`. */
  hideWhenUnsupported?: boolean
  /** Receives the new enabled state after a successful push toggle. */
  onToggle?: (enabled: boolean) => void
}

/** Props for the current-device section. */
export type ThisDeviceSectionProps = SectionContentProps & SettingsSectionCollapsibleProps

/** Props for the {@link TiersUpgradeSection} component. */
export interface TiersUpgradeSectionProps
  extends SectionContentProps, SettingsSectionCollapsibleProps {
  /** Optional `id` on the section heading, linked to `<section aria-labelledby>`. */
  headingId?: string
  /**
   * Presentation layout:
   * - `'summary'` (default): single current-plan row + Upgrade modal / Cancel button.
   * - `'cards'`: inline plan cards with current-plan badge, features, and per-card action buttons.
   * - `'custom'`: renders only the section heading, error alerts, and `children` (which can read `useTiersUpgrade()`).
   */
  layout?: TiersUpgradeLayout
  /** Optional caller-supplied tier list (skips fetching `/api/billing/tiers`). */
  tiers?: readonly Tier[]
  /** Optional caller-supplied current plan key (skips relying on `/api/billing/status`). */
  currentPlanKey?: string | null
  /** Optional caller-supplied current plan display name. */
  currentPlanName?: string | null
  /** Optional override indicating whether the current plan is free. */
  isFree?: boolean
  /** Optional override indicating whether the current paid plan auto-renews (when `false`, `'cards'` layout offers Renew). */
  autoRenews?: boolean
  /**
   * Custom handler invoked when selecting a tier/price (replaces `POST /api/billing/checkout`).
   * Return `false` (for example after opening an external checkout page) to skip transient `doneLabel` feedback.
   */
  onSelectTier?: (tier: Tier, price: TierPrice) => void | boolean | Promise<void | boolean>
  /** Custom handler invoked when cancelling/downgrading (replaces `POST /api/billing/cancel`). */
  onCancel?: () => void | boolean | Promise<void | boolean>
  /** Optional transient button label shown briefly after downgrading/cancelling when the tier omits `doneLabel`. */
  cancelDoneLabel?: string
  /** Duration in milliseconds to display `doneLabel` / `cancelDoneLabel` after a successful action. Defaults to `2500`. */
  successFeedbackMs?: number
  /**
   * How the page leaves for the checkout URL the server returns. Defaults to a
   * full-page navigation (`openUrl` from `@molecule/app-utilities`).
   */
  redirectToCheckout?: (checkoutUrl: string) => void
}
