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

interface SectionContentProps {
  /** Additional content projected into the section from the host template. */
  children?: unknown
  /** Additional classes on the section root. */
  className?: string
}

/** Props for `SettingsSection`. */
export interface SettingsSectionProps extends SectionContentProps {
  /** Optional heading for the section. */
  title?: string
  /** Optional id for the heading element; also wired as `aria-labelledby` on the section. */
  headingId?: string
  /** Optional description above the projected content. */
  description?: string
  /** Optional value for the section's `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props for `AccountSection`. */
export interface AccountSectionProps extends SectionContentProps {
  /** Show the built-in name field. Defaults to true. */
  showName?: boolean
  /** Show the built-in email field. Defaults to true. */
  showEmail?: boolean
}

/** Props for `AppearanceSection`. */
export type AppearanceSectionProps = SectionContentProps

/** Props for `AuthSection`. Same name and meaning as the React component's. */
export interface AuthSectionProps extends SectionContentProps {
  /**
   * Show the two-factor row. Set false when the API has no two-factor provider
   * (no `POST /users/:id/verify-two-factor` route). Default true. Bound in a template as
   * `[twoFactor]="false"`.
   */
  twoFactor?: boolean
  /** Require the current password when enabling or disabling two-factor authentication. */
  requirePasswordForTwoFactor?: boolean
  /** Called with the response body after two-factor authentication is enabled. */
  onTwoFactorEnabled?: (result: unknown) => void
}

/** Props for `BillingSection`. */
export interface BillingSectionProps extends SectionContentProps {
  /** Fallback plan name when the billing status is unavailable. */
  plan?: string
  /** Route opened by the Upgrade button. */
  upgradeTo: string
}

/** Props for `LogOutDeleteSection`. */
export interface LogOutDeleteSectionProps extends SectionContentProps {
  /** Runs before explicit sign-out. Reject to cancel sign-out. */
  onBeforeLogout?: () => void | Promise<void>
  /** Runs after successful explicit sign-out, before the panel closes. */
  onAfterLogout?: () => void
  /** Runs before account deletion. Reject to cancel deletion. */
  onBeforeDelete?: () => void | Promise<void>
  /** Require an authentication code to delete the account. Defaults to false. */
  requireTwoFactorOnDelete?: boolean
}

/** Props for `ThisDeviceSection`. */
export type ThisDeviceSectionProps = SectionContentProps

/**
 * Props for `TiersUpgradeSection` — the same props
 * `@molecule/app-settings-panel-react` accepts.
 */
export interface TiersUpgradeSectionProps extends SectionContentProps {
  /**
   * How the page leaves for the checkout URL the server returns. Defaults to a
   * full-page navigation (`openUrl` from `@molecule/app-utilities`).
   */
  redirectToCheckout?: (checkoutUrl: string) => void
}
