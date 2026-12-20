/**
 * Shared types of `@molecule/app-settings-panel-solid`.
 *
 * @module
 */

import type { JSX } from 'solid-js'

interface SectionContentProps {
  /** Optional `data-mol-id` attribute applied to the root section element. */
  dataMolId?: string
  /** Content to render inside the section after its built-in content. */
  children?: JSX.Element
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

/** Props for the billing summary section. */
export interface BillingSectionProps extends SectionContentProps, SettingsSectionCollapsibleProps {
  /** Fallback plan label when the status endpoint is unavailable. */
  plan?: string
  /** The app's page for choosing a plan, which the Upgrade button opens. */
  upgradeTo: string
}

/** Input handed to a custom {@link LogOutDeleteSectionProps.onDelete} handler. */
export interface DeleteAccountInput {
  userId: string
  password: string
  twoFactorCode?: string
  confirmation?: string
}

/** Props for the sign-out and account deletion section. */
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
  /** Require a code verified by the app's account deletion endpoint. */
  requireTwoFactorOnDelete?: boolean
}

/** Props for the current-device section. */
export type ThisDeviceSectionProps = SectionContentProps & SettingsSectionCollapsibleProps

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
