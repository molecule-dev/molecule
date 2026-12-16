/**
 * Shared types of `@molecule/app-settings-panel-solid`.
 *
 * @module
 */

import type { JSX } from 'solid-js'

interface SectionContentProps {
  /** Content to render inside the section after its built-in content. */
  children?: JSX.Element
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

/**
 * Context published by `<SettingsContainer>` to its children.
 *
 * The container owns the dismiss-the-panel handler; sub-components
 * that need to close after an action (logout, delete account, email
 * error) read it from context rather than threading the prop down.
 */
export interface SettingsPanelContextValue {
  /** Dismisses the settings panel (the container's `onClose` prop). */
  onClose: () => void
}

/** A user's registered device (subset rendered in the settings list). */
export interface Device {
  /** The device's id on the wire (`DELETE /api/devices/:id`). */
  id: string
  /** The device's display name; may be empty (the platform is shown then). */
  name: string
  /** The device's platform (`ios`, `linux`, …). */
  platform: string
  /** When the device was last seen, as the API renders it. */
  lastSeen?: string
  /** `true` for the device making the current request (the API marks it). */
  isCurrent?: boolean
}

/** Props for {@link TiersUpgradeSection}. */
export interface TiersUpgradeSectionProps extends SectionContentProps {
  /**
   * How the page leaves for the checkout URL the server returns. Defaults to a
   * full-page navigation (`openUrl` from `@molecule/app-utilities`).
   */
  redirectToCheckout?: (checkoutUrl: string) => void
}
