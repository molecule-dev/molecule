/**
 * Types for `@molecule/app-settings-panel-svelte`.
 *
 * The Svelte counterpart of `@molecule/app-settings-panel-react`: the same
 * prop names and value shapes as the React components, with `children` and
 * node-valued props typed as Svelte snippets.
 *
 * @module
 */

import type { Snippet } from 'svelte'

interface SectionContentProps {
  /** Additional content rendered inside the section. */
  children?: Snippet
  /** Additional class names for the section root. */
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

/**
 * A user's registered device (subset rendered in the settings list).
 *
 * Same shape as `@molecule/app-settings-panel-react`'s `Device`.
 */
export interface Device {
  /** The device row's id. */
  id: string
  /** The device's display name. */
  name: string
  /** The device's platform (`ios`, `android`, `linux`, …). */
  platform: string
  /** When the device was last seen, as the API reports it. */
  lastSeen?: string
  /** `true` for the device making the current request (the API marks it). */
  isCurrent?: boolean
}

/** Props for the `SettingsContainer` component. */
export interface SettingsContainerProps extends SectionContentProps {
  /** Dismiss-the-panel handler, published to every section through context. */
  onClose: () => void
}

/** Props for a custom settings section. */
export interface SettingsSectionProps extends SectionContentProps, SettingsSectionCollapsibleProps {
  /** Optional heading above the custom content. */
  title?: string
  /** Optional id for the heading element; also wired as `aria-labelledby` on the section. */
  headingId?: string
  /** Optional description above the custom content. */
  description?: string
  /** The section root's `data-mol-id` attribute. */
  dataMolId?: string
}

/** One configurable field rendered by `AccountSection` when `fields` is provided. */
export interface AccountField {
  /** Property key in the user profile and save payload (for example `'firstName'` or `'backupEmail'`). */
  name: string
  /** Visible input label. */
  label: string
  /** HTML input type. Defaults to `'text'`. */
  type?: 'text' | 'email' | 'tel' | 'url'
  /** HTML `autocomplete` hint. */
  autoComplete?: string
  /** Optional `maxLength` constraint. */
  maxLength?: number
  /** Whether a non-empty value is required before saving. */
  required?: boolean
  /**
   * Mark this field as sensitive: changing it triggers `onReauth` (or the
   * built-in Confirm Identity modal) before submitting the save payload.
   */
  sensitive?: boolean
  /** Optional field validator returning an error message string, or null/undefined when valid. */
  validate?: (value: string, values: Record<string, string>) => string | null | undefined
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
  /** Optional `data-mol-id` attribute applied to the root section element. */
  dataMolId?: string
}

/** Props for the appearance settings. */
export interface AppearanceSectionProps
  extends SectionContentProps, SettingsSectionCollapsibleProps {
  /** Optional `data-mol-id` attribute applied to the root section element. */
  dataMolId?: string
}

/** Response body returned by two-factor enrollment. */
export interface TwoFactorResult {
  /** One-time recovery codes returned when enabling two-factor authentication. */
  recoveryCodes?: string[]
  [key: string]: unknown
}

/** Input handed to a custom `AuthSectionProps.onChangePassword` handler. */
export interface ChangePasswordInput {
  /** The user's current password. */
  currentPassword: string
  /** The new password to set. */
  newPassword: string
  /** Two-factor authentication code when required for password changes. */
  twoFactorCode?: string
}

/** Props for `AuthSection`. Same name and meaning as the React component's. */
export interface AuthSectionProps extends SectionContentProps, SettingsSectionCollapsibleProps {
  /**
   * Show the two-factor row. Set false when the API has no two-factor provider
   * (no `POST /users/:id/verify-two-factor` route). Default true.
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
  /** Receives the response body after two-factor authentication is enabled. */
  onTwoFactorEnabled?: (result: unknown) => void
  /** Receives the server's response body after successful recovery-code regeneration. */
  onTwoFactorRegenerated?: (result: unknown) => void
  /** Optional `data-mol-id` attribute applied to the root section element. */
  dataMolId?: string
}

/** Props for the read-only billing plan and upgrade link. */
export interface BillingSectionProps extends SectionContentProps, SettingsSectionCollapsibleProps {
  /** Fallback plan label while the API status is unavailable. */
  plan?: string
  /** The app's route for choosing a plan. */
  upgradeTo: string
  /** Optional `data-mol-id` attribute applied to the root section element. */
  dataMolId?: string
}

/** Props for the `DevicesSection` component. */
export interface DevicesSectionProps extends SectionContentProps, SettingsSectionCollapsibleProps {
  /** Optional `id` on the section heading, linked to `<section aria-labelledby>`. */
  headingId?: string
  /** Optional `data-mol-id` attribute applied to the root section element. */
  dataMolId?: string
  /** Optional caller-supplied device list (skips the built-in `GET /api/devices` fetch). */
  devices?: readonly Device[]
  /** Show a Rename action and built-in rename modal for each device. Defaults to `false` (auto-enabled when `onRename` is provided). */
  allowRename?: boolean
  /** Custom device rename handler replacing `PATCH /api/devices/:id`. */
  onRename?: (device: Device, name: string) => void | Promise<void>
  /** Custom device revoke handler replacing `DELETE /api/devices/:id`. */
  onRevoke?: (device: Device) => void | Promise<void>
  /** Keep devices revoked during this panel session visible in the list marked "Revoked". Defaults to `false`. */
  keepRevokedVisible?: boolean
  /** Show the device count next to the heading. Defaults to `false`. */
  showCount?: boolean
  /** Show `device.lastSeen` under each device name when present. Defaults to `false`. */
  showLastSeen?: boolean
  /**
   * Custom trailing element per device row, replacing the built-in revoke
   * control. Render nothing to suppress the control entirely.
   */
  renderRowIcon?: Snippet<[Device]>
}

/** Input handed to a custom `LogOutDeleteSectionProps.onDelete` handler. */
export interface DeleteAccountInput {
  /** The signed-in user's id. */
  userId: string
  /** The password entered in the confirmation dialog. */
  password: string
  /** Two-factor authentication code when `requireTwoFactorOnDelete` is true. */
  twoFactorCode?: string
  /** Typed confirmation text when `confirmText` is set. */
  confirmation?: string
}

/** Props for the sign-out and delete-account actions. */
export interface LogOutDeleteSectionProps extends SectionContentProps {
  /** Awaited before an explicit sign-out. Reject to cancel it. */
  onBeforeLogout?: () => void | Promise<void>
  /**
   * Replaces the default `auth.logout()` call (for example, when another tab
   * already replaced the session and the caller wants to clear local state
   * without revoking the other tab's session).
   */
  onLogout?: () => void | Promise<void>
  /** Awaited after an explicit sign-out succeeds, before closing the panel and navigating. */
  onAfterLogout?: () => void | Promise<void>
  /** Route navigated to after signing out or deleting the account. Defaults to `'/login'`. */
  redirectTo?: string
  /** Show the delete-account trigger and modal. Defaults to `true`. */
  showDelete?: boolean
  /** Awaited before requesting account deletion. Reject or dismiss the dialog to cancel it. */
  onBeforeDelete?: () => void | Promise<void>
  /** Replaces the default `DELETE /api/users/:id` request. */
  onDelete?: (input: DeleteAccountInput) => void | Promise<void>
  /** Awaited after account deletion and session cleanup succeed, before closing the panel and navigating. */
  onAfterDelete?: () => void | Promise<void>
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
  /**
   * Require a two-factor code verified by the app's account deletion endpoint.
   * Defaults to false.
   */
  requireTwoFactorOnDelete?: boolean
  /** Optional `data-mol-id` attribute applied to the root section element. */
  dataMolId?: string
}

/** Props for the current device details. */
export interface ThisDeviceSectionProps
  extends SectionContentProps, SettingsSectionCollapsibleProps {
  /** Optional `data-mol-id` attribute applied to the root section element. */
  dataMolId?: string
}

/** Layout modes supported by `TiersUpgradeSection`. */
export type TiersUpgradeLayout = 'summary' | 'cards' | 'custom'

/** Props for the `TiersUpgradeSection` component. */
export interface TiersUpgradeSectionProps
  extends SectionContentProps, SettingsSectionCollapsibleProps {
  /** Optional `id` on the section heading, linked to `<section aria-labelledby>`. */
  headingId?: string
  /** Optional `data-mol-id` attribute applied to the root section element. */
  dataMolId?: string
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

/**
 * The profile values `AccountSection` edits (its default controlled form fields).
 * Same shape the React component keeps.
 */
export interface AccountValues {
  /** The user's display name. */
  name: string
  /** The user's email address (blank for phone/handle accounts). */
  email: string
}

/**
 * The two-factor enrollment payload `POST /users/:id/verify-two-factor`
 * answers with (`action: 'setup'`).
 */
export interface TwoFactorSetup {
  /** The QR code image URL to scan into an authenticator app. */
  QRImageUrl?: string
  /** The `otpauth://` key URL behind the QR code. */
  keyUrl?: string
  /** The base32 secret, shown for manual entry. */
  secret?: string
}

/** One price of a billing tier, mapped from `/api/billing/tiers`. */
export interface TierPrice {
  /** The Stripe price id, when the price is purchasable. */
  stripePriceId?: string | null
  /** The billing interval (`month`, `year`). */
  interval: string
  /** The formatted price label (`$9`). */
  priceLabel: string
}

/** One feature entry on a {@link Tier} card (plain string or included/excluded descriptor). */
export interface TierFeature {
  /** Visible feature label. */
  label: string
  /** Defaults to `true`. Set `false` for features not included in this tier. */
  included?: boolean
}

/** Per-state custom action button labels for a {@link Tier}. */
export interface TierActionLabels {
  /** Label when subscribing or switching to this tier. */
  subscribe?: string
  /** Label when renewing the current non-auto-renewing tier. */
  renew?: string
  /** Label when downgrading to this free tier. */
  downgrade?: string
  /** Label when this tier cannot be checked out (disabled button). */
  unavailable?: string
}

/** One billing tier, mapped from `/api/billing/tiers` or passed directly via `tiers`. */
export interface Tier {
  /** The tier's plan key (`free`, `pro`, …). */
  planKey: string
  /** The tier's display name. */
  name: string
  /** The tier's prices. */
  prices: TierPrice[]
  /** Optional short tier description shown in `'cards'` layout and the upgrade modal. */
  description?: string
  /** Optional feature bullet list shown in `'cards'` layout and the upgrade modal (strings or `{ label, included? }` entries). */
  features?: readonly (string | TierFeature)[]
  /** Optional status line (for example renewal or expiration date) shown on the card, summary row, and modal. */
  statusNote?: string
  /** Optional custom action button label for actionable states (`subscribe`, `renew`, `downgrade`). Never overrides the disabled `Unavailable` label. */
  actionLabel?: string
  /** Optional per-state custom action button labels; takes precedence over `actionLabel`. */
  actionLabels?: TierActionLabels
  /** Optional transient button label shown briefly after this tier's action succeeds (for example `'Purchased!'`). */
  doneLabel?: string
  /** Mark a non-free tier as unavailable (`true`) or explicitly allow `onSelectTier` without a `stripePriceId` (`false`). */
  unavailable?: boolean
}
