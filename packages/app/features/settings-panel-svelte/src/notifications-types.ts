/**
 * Types for `@molecule/app-settings-panel-svelte/notifications`.
 *
 * Kept separate from `./types.js` so apps importing the root entry without web
 * push do not pull `@molecule/app-push` into their type graph.
 *
 * @module
 */

import type { Snippet } from 'svelte'

import type { PushToggleResult } from '@molecule/app-push'

import type { SettingsSectionCollapsibleProps } from './types.js'

/** Return type accepted by custom `NotificationsSectionProps.onEnable` / `onDisable` handlers. */
export type PushToggleOutcome = boolean | PushToggleResult | void

/** Props for the current device's push notification settings. */
export interface NotificationsSectionProps extends SettingsSectionCollapsibleProps {
  /** Additional content rendered inside the section. */
  children?: Snippet
  /** Additional class names for the section root. */
  className?: string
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
  /** Receives the new setting after a successful user-initiated toggle. */
  onToggle?: (enabled: boolean) => void
  /** Optional `data-mol-id` attribute applied to the root section element. */
  dataMolId?: string
}
