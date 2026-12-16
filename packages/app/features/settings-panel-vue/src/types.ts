/**
 * Types for the Vue settings panel.
 *
 * @module
 */

import type { VNodeChild } from 'vue'

interface SectionContentProps {
  /** Content to render inside the section after its built-in content. */
  children?: VNodeChild
  /** Additional classes on the section root. */
  className?: string
}

/** Props for a custom settings section. */
export interface SettingsSectionProps extends SectionContentProps {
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
export interface AccountSectionProps extends SectionContentProps {
  /** Show the name field (default true). */
  showName?: boolean
  /** Show the email field (default true). */
  showEmail?: boolean
}

/** Props for the appearance section. */
export type AppearanceSectionProps = SectionContentProps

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
export interface AuthSectionProps extends SectionContentProps {
  /**
   * Show the two-factor row. Set false when the API has no two-factor provider
   * (no `POST /users/:id/verify-two-factor` route). Default true. Bound in a template as
   * `:two-factor="false"`.
   */
  twoFactor?: boolean
  /** Require and send the current password when the two-factor endpoint verifies it. */
  requirePasswordForTwoFactor?: boolean
  /** Receives the server's response body after enabling two-factor authentication. */
  onTwoFactorEnabled?: (result: unknown) => void
}

/** Props for the billing summary section. */
export interface BillingSectionProps extends SectionContentProps {
  /** Fallback plan label when the status endpoint is unavailable. */
  plan?: string
  /** The app's page for choosing a plan, which the Upgrade button opens. */
  upgradeTo: string
}

/** Props for the sign-out and account deletion section. */
export interface LogOutDeleteSectionProps extends SectionContentProps {
  /** Runs before explicit sign-out. Reject to cancel sign-out. */
  onBeforeLogout?: () => Promise<void> | void
  /** Runs after a successful explicit sign-out, before closing and navigating. */
  onAfterLogout?: () => void
  /** Runs before account deletion. Reject to cancel deletion. */
  onBeforeDelete?: () => Promise<void> | void
  /** Require and send a two-factor code when the account deletion endpoint verifies it. */
  requireTwoFactorOnDelete?: boolean
}

/** Props for the push notifications section. */
export interface NotificationsSectionProps extends SectionContentProps {
  /** Receives the new enabled state after a successful push toggle. */
  onToggle?: (enabled: boolean) => void
}

/** Props for the current-device section. */
export type ThisDeviceSectionProps = SectionContentProps

/** Props for the {@link TiersUpgradeSection} component. */
export interface TiersUpgradeSectionProps extends SectionContentProps {
  /**
   * How the page leaves for the checkout URL the server returns. Defaults to a
   * full-page navigation (`openUrl` from `@molecule/app-utilities`).
   */
  redirectToCheckout?: (checkoutUrl: string) => void
}
