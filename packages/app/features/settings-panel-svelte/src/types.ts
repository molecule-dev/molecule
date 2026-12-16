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
export interface SettingsSectionProps extends SectionContentProps {
  /** Optional heading above the custom content. */
  title?: string
  /** Optional id for the heading element; also wired as `aria-labelledby` on the section. */
  headingId?: string
  /** Optional description above the custom content. */
  description?: string
  /** The section root's `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props for the account fields. */
export interface AccountSectionProps extends SectionContentProps {
  /** Show the built-in name field. Defaults to true. */
  showName?: boolean
  /** Show the built-in email field. Defaults to true. */
  showEmail?: boolean
}

/** Props for the appearance settings. */
export interface AppearanceSectionProps {
  /** Additional content rendered after the theme toggle. */
  children?: Snippet
  /** Additional class names for the appearance section. */
  className?: string
}

/** Props for `AuthSection`. Same name and meaning as the React component's. */
export interface AuthSectionProps extends SectionContentProps {
  /**
   * Show the two-factor row. Set false when the API has no two-factor provider
   * (no `POST /users/:id/verify-two-factor` route). Default true.
   */
  twoFactor?: boolean
  /**
   * Require the current password to enable or disable two-factor authentication.
   * The app's verification endpoint must validate the password. Defaults to false.
   */
  requirePasswordForTwoFactor?: boolean
  /** Receives the response body after two-factor authentication is enabled. */
  onTwoFactorEnabled?: (result: unknown) => void
}

/** Props for the read-only billing plan and upgrade link. */
export interface BillingSectionProps extends SectionContentProps {
  /** Fallback plan label while the API status is unavailable. */
  plan?: string
  /** The app's route for choosing a plan. */
  upgradeTo: string
}

/** Props for the `DevicesSection` component. */
export interface DevicesSectionProps extends SectionContentProps {
  /**
   * Custom trailing element per device row, replacing the built-in revoke
   * control. Render nothing to suppress the control entirely.
   */
  renderRowIcon?: Snippet<[Device]>
}

/** Props for the sign-out and delete-account actions. */
export interface LogOutDeleteSectionProps extends SectionContentProps {
  /** Runs before explicit sign-out. Rejecting cancels sign-out. */
  onBeforeLogout?: () => void | Promise<void>
  /** Runs after successful explicit sign-out, before closing the panel. */
  onAfterLogout?: () => void
  /** Runs before the account deletion request. Rejecting cancels deletion. */
  onBeforeDelete?: () => void | Promise<void>
  /**
   * Require a two-factor code verified by the app's account deletion endpoint.
   * Defaults to false.
   */
  requireTwoFactorOnDelete?: boolean
}

/** Props for the current device's push notification settings. */
export interface NotificationsSectionProps extends SectionContentProps {
  /** Receives the new setting after a successful user-initiated toggle. */
  onToggle?: (enabled: boolean) => void
}

/** Props for the current device details. */
export interface ThisDeviceSectionProps {
  /** Additional content rendered after the device details. */
  children?: Snippet
  /** Additional class names for the current-device section. */
  className?: string
}

/** Props for the `TiersUpgradeSection` component. */
export interface TiersUpgradeSectionProps extends SectionContentProps {
  /**
   * How the page leaves for the checkout URL the server returns. Defaults to a
   * full-page navigation (`openUrl` from `@molecule/app-utilities`).
   */
  redirectToCheckout?: (checkoutUrl: string) => void
}

/**
 * The profile values `AccountSection` edits (its controlled form fields).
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
  stripePriceId?: string
  /** The billing interval (`month`, `year`). */
  interval: string
  /** The formatted price label (`$9`). */
  priceLabel: string
}

/** One paid tier, mapped from `/api/billing/tiers`. */
export interface Tier {
  /** The tier's plan key (`free`, `pro`, …). */
  planKey: string
  /** The tier's display name. */
  name: string
  /** The tier's prices. */
  prices: TierPrice[]
}
