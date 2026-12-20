/**
 * Types of `@molecule/app-settings-panel-angular` — the Angular counterpart of
 * `@molecule/app-settings-panel-react`, same props and DOM.
 *
 * @module
 */

/**
 * Context published by `<SettingsContainer>` to its children (the same shape
 * React's `SettingsPanelContext` carries).
 *
 * The container owns the dismiss-the-panel handler; sub-components that need
 * to close after an action (logout, delete account) read it from the context
 * rather than threading the prop down.
 */
export interface SettingsPanelContextValue {
  /** Closes the settings panel (the container's `onClose` prop). */
  onClose: () => void
}

/**
 * A user's registered device (subset rendered in the settings list) — the
 * same shape React's `DevicesSection` renders.
 */
export interface Device {
  /** The device row's id. */
  id: string
  /** Display name (blank rows fall back to the platform). */
  name: string
  /** Platform label. */
  platform: string
  /** Human-readable last-seen text, when the API supplies one. */
  lastSeen?: string
  /** `true` for the device making the current request (the API marks it). */
  isCurrent?: boolean
}

/** One configurable field rendered by {@link AccountSection} when `fields` is provided. */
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

/** The two-factor enrollment data `POST /users/:id/verify-two-factor` returns. */
export interface TwoFactorSetup {
  QRImageUrl?: string
  keyUrl?: string
  secret?: string
}

/** Response body returned by two-factor enrollment. */
export interface TwoFactorResult {
  recoveryCodes?: string[]
  [key: string]: unknown
}

/** Input handed to a custom {@link AuthSectionProps.onChangePassword} handler. */
export interface ChangePasswordInput {
  currentPassword: string
  newPassword: string
  twoFactorCode?: string
}

/** Input handed to a custom {@link LogOutDeleteSectionProps.onDelete} handler. */
export interface DeleteAccountInput {
  userId: string
  password: string
  twoFactorCode?: string
  confirmation?: string
}

/** One price of a billing tier, mapped from `/api/billing/tiers`. */
export interface TierPrice {
  stripePriceId?: string | null
  interval: string
  priceLabel: string
}

/** One feature entry on a {@link Tier} card (plain string or included/excluded descriptor). */
export interface TierFeature {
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
  planKey: string
  name: string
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

/** Layout modes supported by `TiersUpgradeSection`. */
export type TiersUpgradeLayout = 'summary' | 'cards' | 'custom'

/** Context value published by `TiersUpgradeSection` for composable child views. */
export interface TiersUpgradeContextValue {
  plan: string | null
  planKey: string | null
  isFree: boolean
  autoRenews: boolean
  tiers: readonly Tier[]
  upgradeLoading: string | null
  upgradeError: string
  cancelError: string
  startCheckout: (stripePriceId: string, tier?: Tier, price?: TierPrice) => Promise<void>
  cancelSubscription: () => Promise<void>
  openUpgradeModal: () => void
  closeUpgradeModal: () => void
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

interface SectionContentProps {
  /** Optional `data-mol-id` attribute applied to the root section element. */
  dataMolId?: string
  /** Additional content projected into the section from the host template. */
  children?: unknown
  /** Additional classes on the section root. */
  className?: string
}

/** Props for `SettingsSection`. */
export interface SettingsSectionProps extends SectionContentProps, SettingsSectionCollapsibleProps {
  /** Optional heading for the section. */
  title?: string
  /** Optional id for the heading element; also wired as `aria-labelledby` on the section. */
  headingId?: string
  /** Optional description above the projected content. */
  description?: string
}

/** Props for `AccountSection`. */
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
  /** Initial values for `fields` (falls back to matching string fields on `useAuth().user()`). */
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

/** Props for `AppearanceSection`. */
export type AppearanceSectionProps = SectionContentProps & SettingsSectionCollapsibleProps

/** Props for `AuthSection`. Same name and meaning as the React component's. */
export interface AuthSectionProps extends SectionContentProps, SettingsSectionCollapsibleProps {
  /**
   * Show the two-factor row. Set false when the API has no two-factor provider
   * (no `POST /users/:id/verify-two-factor` route). Default true. Bound in a template as
   * `[twoFactor]="false"`.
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
  /** Called with the response body after two-factor authentication is enabled. */
  onTwoFactorEnabled?: (result: unknown) => void
  /** Receives the server's response body after successful recovery-code regeneration. */
  onTwoFactorRegenerated?: (result: unknown) => void
}

/** Props for `BillingSection`. */
export interface BillingSectionProps extends SectionContentProps, SettingsSectionCollapsibleProps {
  /** Fallback plan name when the billing status is unavailable. */
  plan?: string
  /** Route opened by the Upgrade button. */
  upgradeTo: string
}

/** Props for `LogOutDeleteSection`. */
export interface LogOutDeleteSectionProps extends SectionContentProps {
  /** Runs before explicit sign-out. Reject to cancel sign-out. */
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
  /** Runs before account deletion. Reject to cancel deletion. */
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
  /** Require an authentication code to delete the account. Defaults to false. */
  requireTwoFactorOnDelete?: boolean
}

/** Props for `ThisDeviceSection`. */
export type ThisDeviceSectionProps = SectionContentProps & SettingsSectionCollapsibleProps

/**
 * Props for `TiersUpgradeSection` — the same props
 * `@molecule/app-settings-panel-react` accepts.
 */
export interface TiersUpgradeSectionProps
  extends SectionContentProps, SettingsSectionCollapsibleProps {
  /** Optional `id` on the section heading, linked to `<section aria-labelledby>`. */
  headingId?: string
  /**
   * Presentation layout:
   * - `'summary'` (default): single current-plan row + Upgrade modal / Cancel button.
   * - `'cards'`: inline plan cards with current-plan badge, features, and per-card action buttons.
   * - `'custom'`: renders only the section heading, error alerts, and projected children (which can read `useTiersUpgrade()`).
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
